#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <CoreFoundation/CoreFoundation.h>
#import <IOKit/hid/IOHIDManager.h>
#import <IOKit/hidsystem/IOHIDEventSystemClient.h>
#import <IOKit/hidsystem/IOHIDLib.h>
#import <IOKit/hidsystem/IOHIDServiceClient.h>
#import <IOKit/hidsystem/IOLLEvent.h>
#import <IOKit/hidsystem/ev_keymap.h>

#include <math.h>
#include <os/lock.h>
#include <pthread.h>
#include <pthread/qos.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

enum {
    AXONKEY_EVENT_BACKEND_READY = 1,
    AXONKEY_EVENT_DEVICE_CONNECTED = 2,
    AXONKEY_EVENT_DEVICE_DISCONNECTED = 3,
    AXONKEY_EVENT_INPUT_REPORT = 4,
    AXONKEY_EVENT_BACKEND_ERROR = 5,
    AXONKEY_EVENT_TICK = 6,
    AXONKEY_EVENT_MODIFIER_MAPPINGS_CHANGED = 7,
    AXONKEY_EVENT_MODIFIER_MAPPING_DIAGNOSTIC = 8,
};

enum {
    AXONKEY_CAPTURE_NONE = 0,
    AXONKEY_CAPTURE_SEIZED = 1,
    AXONKEY_CAPTURE_FILTERED = 2,
    AXONKEY_CAPTURE_HARDWARE_MODIFIER_MAPPINGS = 4,
    AXONKEY_NATIVE_EVENT_KEYBOARD = 1,
    AXONKEY_NATIVE_EVENT_SYSTEM = 2,
    AXONKEY_SOURCE_FILTER_FN = 1,
    AXONKEY_SOURCE_FILTER_ESCAPE = 2,
    AXONKEY_MAX_PENDING_EVENTS = 32,
    AXONKEY_MAX_HELD_EVENTS = 16,
    AXONKEY_MAX_ACTIVE_USAGES = 32,
};

static const int64_t AXONKEY_SYNTHETIC_EVENT_MARKER = 0x41584F4E4B4559;
// Quartz stores NX_SYSDEFINED data1 in this low-level event field. AppKit's
// eventWithCGEvent: can enter HIToolbox and assert when called from our HID thread.
static const CGEventField AXONKEY_SYSTEM_EVENT_DATA1_FIELD = (CGEventField)149;

typedef bool (*AxonkeyStopCallback)(void *context);
typedef void (*AxonkeyEventCallback)(
    void *context,
    int event,
    uint32_t report_id,
    const uint8_t *bytes,
    size_t length,
    int code
);

typedef size_t (*AxonkeyDecodeReportCallback)(
    void *context,
    uint32_t report_id,
    const uint8_t *bytes,
    size_t length,
    uint64_t *usages,
    size_t capacity
);

typedef struct {
    void *context;
    AxonkeyStopCallback should_stop;
    AxonkeyEventCallback on_event;
    AxonkeyDecodeReportCallback decode_report;
} AxonkeyCallbacks;

typedef struct {
    uint64_t source;
    uint64_t destination;
} AxonkeyHardwareModifierMapping;

typedef struct {
    uint64_t usage;
    int kind;
    int code;
    uint32_t flags;
} AxonkeyNativeSource;

typedef struct {
    int kind;
    int code;
    bool down;
    CFAbsoluteTime expires_at;
} AxonkeyPendingEvent;

typedef struct {
    int kind;
    int code;
    size_t count;
} AxonkeyHeldEvent;

typedef struct {
    const AxonkeyCallbacks *callbacks;
    bool capture;
    uint16_t vendor_id;
    uint16_t product_id;
    const AxonkeyNativeSource *sources;
    size_t source_count;
    CFStringRef target_serial;
    CFMutableSetRef devices;
    CFMutableSetRef seized_devices;
    CFMutableSetRef monitored_devices;
    os_unfair_lock filter_lock;
    CFMachPortRef event_tap;
    CFRunLoopSourceRef event_tap_source;
    CFRunLoopRef event_tap_run_loop;
    pthread_t event_tap_thread;
    bool event_tap_thread_running;
    _Atomic bool event_tap_thread_stop;
    _Atomic bool event_tap_desired_enabled;
    _Atomic bool event_tap_invalidated;
    AxonkeyPendingEvent pending_events[AXONKEY_MAX_PENDING_EVENTS];
    size_t pending_event_count;
    AxonkeyHeldEvent held_events[AXONKEY_MAX_HELD_EVENTS];
    size_t held_event_count;
    uint64_t active_usages[AXONKEY_MAX_ACTIVE_USAGES];
    size_t active_usage_count;
    const AxonkeyHardwareModifierMapping *modifier_mappings;
    size_t modifier_mapping_count;
    bool modifier_mappings_active;
    CFAbsoluteTime modifier_mapping_retry_at;
    CFTimeInterval modifier_mapping_retry_delay;
    unsigned int modifier_mapping_attempt;
    IOHIDEventSystemClientRef event_system_client;
    CFMutableDictionaryRef original_modifier_mappings;
    const uint64_t *cleanup_modifier_mapping_sources;
    size_t cleanup_modifier_mapping_source_count;
} AxonkeyInputState;

static void axonkey_emit(
    AxonkeyInputState *state, int event, uint32_t report_id,
    const uint8_t *bytes, size_t length, int code
);

static void axonkey_mapping_diagnostic(
    AxonkeyInputState *state, const char *reason, CFTypeRef registry_id, bool failed
) {
    int64_t registry = 0;
    if (registry_id != NULL && CFGetTypeID(registry_id) == CFNumberGetTypeID()) {
        CFNumberGetValue((CFNumberRef)registry_id, kCFNumberSInt64Type, &registry);
    }
    char message[384];
    snprintf(message, sizeof(message),
        "HID hardware mappings: attempt=%u reason=%s registry_id=0x%llx mappings=%zu retry_delay_ms=%.0f",
        state->modifier_mapping_attempt, reason, (unsigned long long)registry,
        state->modifier_mapping_count, state->modifier_mapping_retry_delay * 1000);
    axonkey_emit(state, AXONKEY_EVENT_MODIFIER_MAPPING_DIAGNOSTIC, 0,
        (const uint8_t *)message, strlen(message), failed ? 1 : 0);
}

static bool axonkey_cf_number_get_u64(CFTypeRef value, uint64_t *result) {
    if (value == NULL || result == NULL || CFGetTypeID(value) != CFNumberGetTypeID()) {
        return false;
    }
    return CFNumberGetValue((CFNumberRef)value, kCFNumberSInt64Type, result);
}

static bool axonkey_service_matches_device(AxonkeyInputState *state, IOHIDServiceClientRef service) {
    if (service == NULL) {
        return false;
    }
    CFTypeRef vendor = IOHIDServiceClientCopyProperty(service, CFSTR(kIOHIDVendorIDKey));
    CFTypeRef product = IOHIDServiceClientCopyProperty(service, CFSTR(kIOHIDProductIDKey));
    uint64_t vendor_id = 0;
    uint64_t product_id = 0;
    bool matches = axonkey_cf_number_get_u64(vendor, &vendor_id) &&
        axonkey_cf_number_get_u64(product, &product_id) &&
        vendor_id == state->vendor_id && product_id == state->product_id;
    if (vendor != NULL) CFRelease(vendor);
    if (product != NULL) CFRelease(product);
    if (matches && state->target_serial != NULL) {
        // Bluetooth event services can omit SerialNumber from CopyProperty;
        // the same service's registry entry retains the physical identity.
        CFTypeRef serial = IOHIDServiceClientCopyProperty(service, CFSTR(kIOHIDSerialNumberKey));
        if (serial == NULL) {
            uint64_t registry_id = 0;
            if (axonkey_cf_number_get_u64(IOHIDServiceClientGetRegistryID(service), &registry_id)) {
                io_service_t entry = IOServiceGetMatchingService(kIOMainPortDefault, IORegistryEntryIDMatching(registry_id));
                if (entry != IO_OBJECT_NULL) {
                    serial = IORegistryEntrySearchCFProperty(entry, kIOServicePlane,
                        CFSTR(kIOHIDSerialNumberKey), kCFAllocatorDefault,
                        kIORegistryIterateRecursively | kIORegistryIterateParents);
                    IOObjectRelease(entry);
                }
            }
        }
        matches = serial != NULL && CFEqual(serial, state->target_serial);
        if (serial != NULL) CFRelease(serial);
    }
    return matches;
}

static bool axonkey_mapping_get_source(CFTypeRef value, uint64_t *source) {
    if (value == NULL || CFGetTypeID(value) != CFDictionaryGetTypeID()) {
        return false;
    }
    CFTypeRef source_value = CFDictionaryGetValue(
        (CFDictionaryRef)value,
        CFSTR("HIDKeyboardModifierMappingSrc")
    );
    return axonkey_cf_number_get_u64(source_value, source);
}

static bool axonkey_modifier_mapping_has_source(
    const AxonkeyInputState *state,
    uint64_t source
) {
    if (state == NULL || state->modifier_mappings == NULL) {
        return false;
    }
    for (size_t index = 0; index < state->modifier_mapping_count; index += 1) {
        if (state->modifier_mappings[index].source == source) {
            return true;
        }
    }
    return false;
}

static bool axonkey_modifier_mapping_source_should_cleanup(
    const AxonkeyInputState *state,
    uint64_t source
) {
    if (state == NULL || state->cleanup_modifier_mapping_sources == NULL) {
        return false;
    }
    for (size_t index = 0; index < state->cleanup_modifier_mapping_source_count; index += 1) {
        if (state->cleanup_modifier_mapping_sources[index] == source &&
            !axonkey_modifier_mapping_has_source(state, source)) {
            return true;
        }
    }
    return false;
}

static CFMutableArrayRef axonkey_copy_service_mappings(IOHIDServiceClientRef service) {
    CFTypeRef property = IOHIDServiceClientCopyProperty(service, CFSTR("UserKeyMapping"));
    CFMutableArrayRef mappings = NULL;
    if (property != NULL && CFGetTypeID(property) == CFArrayGetTypeID()) {
        mappings = CFArrayCreateMutableCopy(kCFAllocatorDefault, 0, (CFArrayRef)property);
    } else {
        mappings = CFArrayCreateMutable(kCFAllocatorDefault, 0, &kCFTypeArrayCallBacks);
    }
    if (property != NULL) CFRelease(property);
    return mappings;
}

static CFDictionaryRef axonkey_create_usage_mapping(uint64_t source, uint64_t destination) {
    CFNumberRef source_number = CFNumberCreate(
        kCFAllocatorDefault,
        kCFNumberSInt64Type,
        &source
    );
    CFNumberRef destination_number = CFNumberCreate(
        kCFAllocatorDefault,
        kCFNumberSInt64Type,
        &destination
    );
    if (source_number == NULL || destination_number == NULL) {
        if (source_number != NULL) CFRelease(source_number);
        if (destination_number != NULL) CFRelease(destination_number);
        return NULL;
    }
    const void *keys[] = {
        CFSTR("HIDKeyboardModifierMappingSrc"),
        CFSTR("HIDKeyboardModifierMappingDst"),
    };
    const void *values[] = {source_number, destination_number};
    CFDictionaryRef mapping = CFDictionaryCreate(
        kCFAllocatorDefault,
        keys,
        values,
        2,
        &kCFTypeDictionaryKeyCallBacks,
        &kCFTypeDictionaryValueCallBacks
    );
    CFRelease(source_number);
    CFRelease(destination_number);
    return mapping;
}

static CFMutableArrayRef axonkey_copy_replacing_modifier_mappings(
    const AxonkeyInputState *state,
    CFArrayRef current,
    CFArrayRef replacements
) {
    CFMutableArrayRef desired = current == NULL
        ? CFArrayCreateMutable(kCFAllocatorDefault, 0, &kCFTypeArrayCallBacks)
        : CFArrayCreateMutableCopy(kCFAllocatorDefault, 0, current);
    if (desired == NULL) {
        return NULL;
    }
    for (CFIndex index = CFArrayGetCount(desired); index > 0; index -= 1) {
        CFTypeRef mapping = CFArrayGetValueAtIndex(desired, index - 1);
        uint64_t source = 0;
        if (axonkey_mapping_get_source(mapping, &source) &&
            axonkey_modifier_mapping_has_source(state, source)) {
            CFArrayRemoveValueAtIndex(desired, index - 1);
        }
    }
    if (replacements != NULL) {
        for (CFIndex index = 0; index < CFArrayGetCount(replacements); index += 1) {
            CFArrayAppendValue(desired, CFArrayGetValueAtIndex(replacements, index));
        }
    }
    return desired;
}

static CFMutableArrayRef axonkey_copy_original_modifier_mappings(
    const AxonkeyInputState *state,
    CFArrayRef mappings
) {
    CFMutableArrayRef originals = CFArrayCreateMutable(
        kCFAllocatorDefault,
        0,
        &kCFTypeArrayCallBacks
    );
    if (originals == NULL) {
        return NULL;
    }
    if (mappings != NULL) {
        for (CFIndex index = 0; index < CFArrayGetCount(mappings); index += 1) {
            CFTypeRef mapping = CFArrayGetValueAtIndex(mappings, index);
            uint64_t source = 0;
            if (axonkey_mapping_get_source(mapping, &source) &&
                axonkey_modifier_mapping_has_source(state, source)) {
                CFArrayAppendValue(originals, mapping);
            }
        }
    }
    return originals;
}

static CFMutableArrayRef axonkey_create_modifier_mappings(
    const AxonkeyInputState *state
) {
    if (state == NULL || state->modifier_mappings == NULL) {
        return NULL;
    }
    CFMutableArrayRef mappings = CFArrayCreateMutable(
        kCFAllocatorDefault,
        0,
        &kCFTypeArrayCallBacks
    );
    if (mappings == NULL) {
        return NULL;
    }
    for (size_t index = 0; index < state->modifier_mapping_count; index += 1) {
        AxonkeyHardwareModifierMapping requested = state->modifier_mappings[index];
        CFDictionaryRef mapping = axonkey_create_usage_mapping(
            requested.source,
            requested.destination
        );
        if (mapping == NULL) {
            CFRelease(mappings);
            return NULL;
        }
        CFArrayAppendValue(mappings, mapping);
        CFRelease(mapping);
    }
    return mappings;
}

static IOHIDEventSystemClientRef axonkey_refresh_event_system_client(AxonkeyInputState *state) {
    if (state == NULL) {
        return NULL;
    }
    // A long-lived simple client can retain services from before a Bluetooth
    // reconnect. Refresh before reading, restoring, or cleaning UserKeyMapping.
    IOHIDEventSystemClientRef client = IOHIDEventSystemClientCreateSimpleClient(kCFAllocatorDefault);
    if (client != NULL) {
        if (state->event_system_client != NULL) {
            CFRelease(state->event_system_client);
        }
        state->event_system_client = client;
    }
    return state->event_system_client;
}

static void axonkey_restore_modifier_mappings(AxonkeyInputState *state, bool forget_originals) {
    if (state == NULL || state->original_modifier_mappings == NULL) {
        return;
    }
    if (CFDictionaryGetCount(state->original_modifier_mappings) == 0) {
        return;
    }
    IOHIDEventSystemClientRef client = axonkey_refresh_event_system_client(state);
    if (client == NULL) {
        return;
    }
    CFArrayRef services = IOHIDEventSystemClientCopyServices(client);
    if (services != NULL) {
        for (CFIndex index = 0; index < CFArrayGetCount(services); index += 1) {
            IOHIDServiceClientRef service = (IOHIDServiceClientRef)CFArrayGetValueAtIndex(
                services,
                index
            );
            if (!axonkey_service_matches_device(state, service)) {
                continue;
            }
            CFTypeRef registry_id = IOHIDServiceClientGetRegistryID(service);
            if (registry_id == NULL) {
                continue;
            }
            CFTypeRef original = CFDictionaryGetValue(
                state->original_modifier_mappings,
                registry_id
            );
            if (original == NULL) {
                continue;
            }
            CFMutableArrayRef current = axonkey_copy_service_mappings(service);
            CFMutableArrayRef restored = axonkey_copy_replacing_modifier_mappings(
                state,
                current,
                (CFArrayRef)original
            );
            if (restored != NULL) {
                if (!IOHIDServiceClientSetProperty(
                    service,
                    CFSTR("UserKeyMapping"),
                    restored
                )) {
                    axonkey_mapping_diagnostic(state, "property_restore_rejected", registry_id, true);
                }
                CFRelease(restored);
            }
            if (current != NULL) CFRelease(current);
        }
        CFRelease(services);
    }
    // A failed attempt may race a disappearing service or fail to roll back.
    // Keep the baseline for the next attempt on the same registry ID.
    if (forget_originals) CFDictionaryRemoveAllValues(state->original_modifier_mappings);
    state->modifier_mappings_active = false;
}

static void axonkey_remove_unconfigured_modifier_mappings(AxonkeyInputState *state) {
    // UserKeyMapping survives a crashed process, so remove managed sources that
    // are no longer present in the current configuration before applying it.
    if (state == NULL ||
        state->cleanup_modifier_mapping_sources == NULL ||
        state->cleanup_modifier_mapping_source_count == 0) {
        return;
    }
    IOHIDEventSystemClientRef client = axonkey_refresh_event_system_client(state);
    if (client == NULL) {
        return;
    }
    CFArrayRef services = IOHIDEventSystemClientCopyServices(client);
    if (services == NULL) {
        return;
    }
    for (CFIndex index = 0; index < CFArrayGetCount(services); index += 1) {
        IOHIDServiceClientRef service = (IOHIDServiceClientRef)CFArrayGetValueAtIndex(
            services,
            index
        );
        if (!axonkey_service_matches_device(state, service)) {
            continue;
        }
        CFMutableArrayRef current = axonkey_copy_service_mappings(service);
        if (current == NULL) {
            continue;
        }
        bool changed = false;
        for (CFIndex mapping_index = CFArrayGetCount(current); mapping_index > 0; mapping_index -= 1) {
            CFTypeRef mapping = CFArrayGetValueAtIndex(current, mapping_index - 1);
            uint64_t source = 0;
            if (axonkey_mapping_get_source(mapping, &source) &&
                axonkey_modifier_mapping_source_should_cleanup(state, source)) {
                CFArrayRemoveValueAtIndex(current, mapping_index - 1);
                changed = true;
            }
        }
        if (changed) {
            IOHIDServiceClientSetProperty(service, CFSTR("UserKeyMapping"), current);
        }
        CFRelease(current);
    }
    CFRelease(services);
}

static bool axonkey_apply_modifier_mappings(AxonkeyInputState *state) {
    if (state == NULL) return false;
    if (state->event_system_client == NULL) {
        axonkey_mapping_diagnostic(state, "hid_client_unavailable", NULL, true);
        return false;
    }
    if (state->original_modifier_mappings == NULL) {
        axonkey_mapping_diagnostic(state, "original_mapping_store_unavailable", NULL, true);
        return false;
    }
    if (state->modifier_mapping_count == 0) return false;
    CFArrayRef services = IOHIDEventSystemClientCopyServices(state->event_system_client);
    if (services == NULL) {
        axonkey_mapping_diagnostic(state, "hid_services_unavailable", NULL, true);
        return false;
    }
    CFMutableArrayRef replacements = axonkey_create_modifier_mappings(state);
    if (replacements == NULL) {
        axonkey_mapping_diagnostic(state, "replacement_allocation_failed", NULL, true);
        CFRelease(services);
        return false;
    }

    size_t target_count = 0;
    bool applied = true;
    for (CFIndex index = 0; index < CFArrayGetCount(services); index += 1) {
        IOHIDServiceClientRef service = (IOHIDServiceClientRef)CFArrayGetValueAtIndex(
            services,
            index
        );
        if (!axonkey_service_matches_device(state, service)) {
            continue;
        }
        target_count += 1;
        CFTypeRef registry_id = IOHIDServiceClientGetRegistryID(service);
        if (registry_id == NULL || CFGetTypeID(registry_id) != CFNumberGetTypeID()) {
            axonkey_mapping_diagnostic(state, "invalid_registry_id", registry_id, true);
            applied = false;
            break;
        }
        CFMutableArrayRef current = axonkey_copy_service_mappings(service);
        if (current == NULL) {
            axonkey_mapping_diagnostic(state, "current_mapping_allocation_failed", registry_id, true);
            applied = false;
            break;
        }
        if (!CFDictionaryContainsKey(state->original_modifier_mappings, registry_id)) {
            CFMutableArrayRef original = axonkey_copy_original_modifier_mappings(state, current);
            if (original == NULL) {
                axonkey_mapping_diagnostic(state, "original_mapping_allocation_failed", registry_id, true);
                CFRelease(current);
                applied = false;
                break;
            }
            CFDictionarySetValue(
                state->original_modifier_mappings,
                registry_id,
                original
            );
            CFRelease(original);
        }
        CFMutableArrayRef desired = axonkey_copy_replacing_modifier_mappings(
            state,
            current,
            replacements
        );
        CFRelease(current);
        if (desired == NULL || !IOHIDServiceClientSetProperty(
            service,
            CFSTR("UserKeyMapping"),
            desired
        )) {
            axonkey_mapping_diagnostic(state,
                desired == NULL ? "desired_mapping_allocation_failed" : "property_write_rejected",
                registry_id, true);
            if (desired != NULL) CFRelease(desired);
            applied = false;
            break;
        }
        CFRelease(desired);
        axonkey_mapping_diagnostic(state, "property_applied", registry_id, false);
    }
    CFRelease(replacements);
    CFRelease(services);

    if (!applied || target_count == 0) {
        if (target_count == 0) axonkey_mapping_diagnostic(state, "no_matching_hid_service", NULL, true);
        axonkey_restore_modifier_mappings(state, false);
        return false;
    }
    state->modifier_mappings_active = true;
    return true;
}

static bool axonkey_native_event_equal(int lhs_kind, int lhs_code, int rhs_kind, int rhs_code) {
    return lhs_kind == rhs_kind && lhs_code == rhs_code;
}

static void axonkey_remove_pending_event(AxonkeyInputState *state, size_t index) {
    if (state == NULL || index >= state->pending_event_count) {
        return;
    }
    size_t remaining = state->pending_event_count - index - 1;
    if (remaining > 0) {
        memmove(
            &state->pending_events[index],
            &state->pending_events[index + 1],
            remaining * sizeof(AxonkeyPendingEvent)
        );
    }
    state->pending_event_count -= 1;
}

static void axonkey_expire_pending_events(AxonkeyInputState *state, CFAbsoluteTime now) {
    if (state == NULL) {
        return;
    }
    for (size_t index = state->pending_event_count; index > 0; index -= 1) {
        if (state->pending_events[index - 1].expires_at <= now) {
            axonkey_remove_pending_event(state, index - 1);
        }
    }
}

static size_t axonkey_held_event_index(AxonkeyInputState *state, int kind, int code) {
    if (state == NULL) {
        return SIZE_MAX;
    }
    for (size_t index = 0; index < state->held_event_count; index += 1) {
        AxonkeyHeldEvent held = state->held_events[index];
        if (axonkey_native_event_equal(held.kind, held.code, kind, code)) {
            return index;
        }
    }
    return SIZE_MAX;
}

static void axonkey_remove_held_event(AxonkeyInputState *state, size_t index) {
    if (state == NULL || index >= state->held_event_count) {
        return;
    }
    size_t remaining = state->held_event_count - index - 1;
    if (remaining > 0) {
        memmove(
            &state->held_events[index],
            &state->held_events[index + 1],
            remaining * sizeof(AxonkeyHeldEvent)
        );
    }
    state->held_event_count -= 1;
}

static void axonkey_append_pending_event(
    AxonkeyInputState *state,
    int kind,
    int code,
    bool down,
    CFAbsoluteTime now
) {
    if (state->pending_event_count == AXONKEY_MAX_PENDING_EVENTS) {
        axonkey_remove_pending_event(state, 0);
    }
    state->pending_events[state->pending_event_count++] = (AxonkeyPendingEvent) {
        .kind = kind,
        .code = code,
        .down = down,
        .expires_at = now + 0.18,
    };
}

static void axonkey_clear_armed_events(AxonkeyInputState *state) {
    if (state == NULL) {
        return;
    }
    os_unfair_lock_lock(&state->filter_lock);
    state->pending_event_count = 0;
    state->held_event_count = 0;
    os_unfair_lock_unlock(&state->filter_lock);
}

static bool axonkey_has_unexpired_pending_events(AxonkeyInputState *state, CFAbsoluteTime now) {
    if (state == NULL) {
        return false;
    }
    os_unfair_lock_lock(&state->filter_lock);
    axonkey_expire_pending_events(state, now);
    bool has_pending = state->pending_event_count > 0;
    os_unfair_lock_unlock(&state->filter_lock);
    return has_pending;
}

static void axonkey_arm_native_event(AxonkeyInputState *state, int kind, int code, bool down) {
    if (state == NULL || state->event_tap == NULL) {
        return;
    }
    CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
    os_unfair_lock_lock(&state->filter_lock);
    axonkey_expire_pending_events(state, now);
    size_t held_index = axonkey_held_event_index(state, kind, code);
    if (down) {
        if (held_index != SIZE_MAX) {
            state->held_events[held_index].count += 1;
        } else if (state->held_event_count < AXONKEY_MAX_HELD_EVENTS) {
            state->held_events[state->held_event_count++] = (AxonkeyHeldEvent) {
                .kind = kind,
                .code = code,
                .count = 1,
            };
        }
    } else {
        for (size_t index = 0; index < state->pending_event_count; index += 1) {
            AxonkeyPendingEvent pending = state->pending_events[index];
            if (pending.down && axonkey_native_event_equal(pending.kind, pending.code, kind, code)) {
                axonkey_remove_pending_event(state, index);
                break;
            }
        }
        if (held_index != SIZE_MAX) {
            if (state->held_events[held_index].count > 1) {
                state->held_events[held_index].count -= 1;
            } else {
                axonkey_remove_held_event(state, held_index);
            }
        }
    }
    axonkey_append_pending_event(state, kind, code, down, now);
    os_unfair_lock_unlock(&state->filter_lock);
}

static void axonkey_arm_usage_events(AxonkeyInputState *state, uint64_t usage, bool down) {
    for (size_t index = 0; index < state->source_count; index += 1) {
        AxonkeyNativeSource source = state->sources[index];
        if (source.usage != usage) {
            continue;
        }
        axonkey_arm_native_event(state, source.kind, source.code, down);
        if ((source.flags & AXONKEY_SOURCE_FILTER_FN) != 0 &&
            !axonkey_modifier_mapping_has_source(state, usage)) {
            // UserKeyMapping can translate a configured source to Fn.
            axonkey_arm_native_event(state, AXONKEY_NATIVE_EVENT_KEYBOARD, 63, down);
        }
        if ((source.flags & AXONKEY_SOURCE_FILTER_ESCAPE) != 0) {
            // Also suppress a pre-existing Escape mapping during setup.
            axonkey_arm_native_event(state, AXONKEY_NATIVE_EVENT_KEYBOARD, 53, down);
        }
        return;
    }
}

static bool axonkey_usage_contains(const uint64_t *usages, size_t count, uint64_t usage) {
    for (size_t index = 0; index < count; index += 1) {
        if (usages[index] == usage) {
            return true;
        }
    }
    return false;
}

static void axonkey_arm_report_events(
    AxonkeyInputState *state,
    uint32_t report_id,
    const uint8_t *report,
    size_t report_length
) {
    if (state == NULL) {
        return;
    }
    uint64_t usages[AXONKEY_MAX_ACTIVE_USAGES] = {0};
    size_t usage_count = state->callbacks->decode_report(
        state->callbacks->context, report_id, report, report_length,
        usages, AXONKEY_MAX_ACTIVE_USAGES
    );
    if (usage_count > AXONKEY_MAX_ACTIVE_USAGES || state->event_tap == NULL) {
        return;
    }
    for (size_t index = 0; index < usage_count; index += 1) {
        if (!axonkey_usage_contains(state->active_usages, state->active_usage_count, usages[index])) {
            axonkey_arm_usage_events(state, usages[index], true);
        }
    }
    for (size_t index = 0; index < state->active_usage_count; index += 1) {
        if (!axonkey_usage_contains(usages, usage_count, state->active_usages[index])) {
            axonkey_arm_usage_events(state, state->active_usages[index], false);
        }
    }
    memcpy(state->active_usages, usages, usage_count * sizeof(uint64_t));
    state->active_usage_count = usage_count;
}

static bool axonkey_modifier_is_down(int code, CGEventFlags flags, bool *down) {
    CGEventFlags device_mask = 0;
    CGEventFlags pair_device_mask = 0;
    CGEventFlags aggregate_mask = 0;
    switch (code) {
        case 55:
            device_mask = NX_DEVICELCMDKEYMASK;
            pair_device_mask = NX_DEVICELCMDKEYMASK | NX_DEVICERCMDKEYMASK;
            aggregate_mask = kCGEventFlagMaskCommand;
            break;
        case 54:
            device_mask = NX_DEVICERCMDKEYMASK;
            pair_device_mask = NX_DEVICELCMDKEYMASK | NX_DEVICERCMDKEYMASK;
            aggregate_mask = kCGEventFlagMaskCommand;
            break;
        case 56:
            device_mask = NX_DEVICELSHIFTKEYMASK;
            pair_device_mask = NX_DEVICELSHIFTKEYMASK | NX_DEVICERSHIFTKEYMASK;
            aggregate_mask = kCGEventFlagMaskShift;
            break;
        case 60:
            device_mask = NX_DEVICERSHIFTKEYMASK;
            pair_device_mask = NX_DEVICELSHIFTKEYMASK | NX_DEVICERSHIFTKEYMASK;
            aggregate_mask = kCGEventFlagMaskShift;
            break;
        case 58:
            device_mask = NX_DEVICELALTKEYMASK;
            pair_device_mask = NX_DEVICELALTKEYMASK | NX_DEVICERALTKEYMASK;
            aggregate_mask = kCGEventFlagMaskAlternate;
            break;
        case 61:
            device_mask = NX_DEVICERALTKEYMASK;
            pair_device_mask = NX_DEVICELALTKEYMASK | NX_DEVICERALTKEYMASK;
            aggregate_mask = kCGEventFlagMaskAlternate;
            break;
        case 59:
            device_mask = NX_DEVICELCTLKEYMASK;
            pair_device_mask = NX_DEVICELCTLKEYMASK | NX_DEVICERCTLKEYMASK;
            aggregate_mask = kCGEventFlagMaskControl;
            break;
        case 62:
            device_mask = NX_DEVICERCTLKEYMASK;
            pair_device_mask = NX_DEVICELCTLKEYMASK | NX_DEVICERCTLKEYMASK;
            aggregate_mask = kCGEventFlagMaskControl;
            break;
        case 57:
            *down = (flags & kCGEventFlagMaskAlphaShift) != 0;
            return true;
        case 63:
            *down = (flags & kCGEventFlagMaskSecondaryFn) != 0;
            return true;
        default:
            return false;
    }
    // When both left and right modifiers of the same pair are held, the aggregate
    // flag remains set when one side is released; inspect the side-specific device
    // bit whenever device-side bits are present.
    if ((flags & aggregate_mask) == 0) {
        *down = false;
    } else if ((flags & pair_device_mask) != 0) {
        *down = (flags & device_mask) != 0;
    } else {
        *down = true;
    }
    return true;
}

static bool axonkey_describe_cg_event(
    CGEventType type,
    CGEventRef event,
    int *kind,
    int *code,
    bool *down
) {
    if (event == NULL || kind == NULL || code == NULL || down == NULL) {
        return false;
    }
    if (type == kCGEventKeyDown || type == kCGEventKeyUp) {
        *kind = AXONKEY_NATIVE_EVENT_KEYBOARD;
        *code = (int)CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
        *down = type == kCGEventKeyDown;
        return true;
    }
    if (type == kCGEventFlagsChanged) {
        *kind = AXONKEY_NATIVE_EVENT_KEYBOARD;
        *code = (int)CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
        return axonkey_modifier_is_down(*code, CGEventGetFlags(event), down);
    }
    if ((uint32_t)type != 14) {
        return false;
    }
    int64_t data1 = CGEventGetIntegerValueField(event, AXONKEY_SYSTEM_EVENT_DATA1_FIELD);
    int edge = (int)((data1 & 0x0000FF00) >> 8);
    if (edge != NX_KEYDOWN && edge != NX_KEYUP) {
        return false;
    }
    *kind = AXONKEY_NATIVE_EVENT_SYSTEM;
    *code = (int)((data1 & 0xFFFF0000) >> 16);
    *down = edge == NX_KEYDOWN;
    return true;
}

static bool axonkey_should_enable_event_tap(const AxonkeyInputState *state) {
    return state != NULL && state->capture &&
        state->monitored_devices != NULL && CFSetGetCount(state->monitored_devices) > 0;
}

static void axonkey_sync_event_tap_enabled(AxonkeyInputState *state) {
    if (state == NULL) {
        return;
    }
    bool want_enabled = axonkey_should_enable_event_tap(state);
    atomic_store_explicit(&state->event_tap_desired_enabled, want_enabled, memory_order_release);
    if (state->event_tap_source == NULL || state->event_tap == NULL || !CFMachPortIsValid(state->event_tap)) {
        if (!want_enabled) {
            axonkey_clear_armed_events(state);
        }
        return;
    }
    if (want_enabled) {
        if (!CGEventTapIsEnabled(state->event_tap)) {
            CGEventTapEnable(state->event_tap, true);
        }
    } else {
        if (CGEventTapIsEnabled(state->event_tap)) {
            CGEventTapEnable(state->event_tap, false);
        }
        axonkey_clear_armed_events(state);
    }
}

static CGEventRef axonkey_event_tap_callback(
    CGEventTapProxy proxy,
    CGEventType type,
    CGEventRef event,
    void *context
) {
    (void)proxy;
    AxonkeyInputState *state = context;
    if (state == NULL) {
        return event;
    }
    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        axonkey_clear_armed_events(state);
        if (state->event_tap != NULL && CFMachPortIsValid(state->event_tap)) {
            if (atomic_load_explicit(&state->event_tap_desired_enabled, memory_order_acquire)) {
                CGEventTapEnable(state->event_tap, true);
            }
        } else {
            atomic_store_explicit(&state->event_tap_invalidated, true, memory_order_release);
        }
        return event;
    }
    // Fast path for normal typing: when no target remote key is armed or held,
    // pass the event straight back without inspecting CGEvent fields or reading the clock.
    os_unfair_lock_lock(&state->filter_lock);
    bool idle = state->pending_event_count == 0 && state->held_event_count == 0;
    os_unfair_lock_unlock(&state->filter_lock);
    if (idle) {
        return event;
    }
    if (CGEventGetIntegerValueField(event, kCGEventSourceUserData) ==
        AXONKEY_SYNTHETIC_EVENT_MARKER) {
        return event;
    }
    int kind = 0;
    int code = 0;
    bool down = false;
    if (!axonkey_describe_cg_event(type, event, &kind, &code, &down)) {
        return event;
    }

    CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
    os_unfair_lock_lock(&state->filter_lock);
    axonkey_expire_pending_events(state, now);
    for (size_t index = 0; index < state->pending_event_count; index += 1) {
        AxonkeyPendingEvent pending = state->pending_events[index];
        if (pending.down == down &&
            axonkey_native_event_equal(pending.kind, pending.code, kind, code)) {
            axonkey_remove_pending_event(state, index);
            os_unfair_lock_unlock(&state->filter_lock);
            return NULL;
        }
    }
    size_t held_index = axonkey_held_event_index(state, kind, code);
    if (down && held_index != SIZE_MAX) {
        if (kind == AXONKEY_NATIVE_EVENT_KEYBOARD &&
            CGEventGetIntegerValueField(event, kCGKeyboardEventAutorepeat) == 0) {
            axonkey_remove_held_event(state, held_index);
            os_unfair_lock_unlock(&state->filter_lock);
            return event;
        }
        os_unfair_lock_unlock(&state->filter_lock);
        return NULL;
    }
    os_unfair_lock_unlock(&state->filter_lock);
    return event;
}

typedef struct {
    AxonkeyInputState *state;
    pthread_mutex_t mutex;
    pthread_cond_t cond;
    bool started;
} AxonkeyEventTapThreadStart;

static void *axonkey_event_tap_thread_main(void *arg) {
    @autoreleasepool {
        pthread_setname_np("Axonkey macOS key tap");
        AxonkeyEventTapThreadStart *handshake = arg;
        AxonkeyInputState *state = handshake->state;
        CFRunLoopRef loop = CFRunLoopGetCurrent();
        CFRetain(loop);
        CFRunLoopAddSource(loop, state->event_tap_source, kCFRunLoopCommonModes);

        pthread_mutex_lock(&handshake->mutex);
        state->event_tap_run_loop = loop;
        handshake->started = true;
        pthread_cond_signal(&handshake->cond);
        pthread_mutex_unlock(&handshake->mutex);

        while (!atomic_load_explicit(&state->event_tap_thread_stop, memory_order_acquire)) {
            @autoreleasepool {
                CFRunLoopRunInMode(kCFRunLoopDefaultMode, 1.0, false);
            }
        }
        CFRunLoopRemoveSource(loop, state->event_tap_source, kCFRunLoopCommonModes);
    }
    return NULL;
}

static bool axonkey_start_event_filter(AxonkeyInputState *state) {
    if (state == NULL) {
        return false;
    }
    CGEventMask event_mask = CGEventMaskBit(kCGEventKeyDown) |
        CGEventMaskBit(kCGEventKeyUp) |
        CGEventMaskBit(kCGEventFlagsChanged) |
        CGEventMaskBit((CGEventType)14);
    state->event_tap = CGEventTapCreate(
        kCGSessionEventTap,
        kCGHeadInsertEventTap,
        kCGEventTapOptionDefault,
        event_mask,
        axonkey_event_tap_callback,
        state
    );
    if (state->event_tap == NULL) {
        return false;
    }
    state->event_tap_source = CFMachPortCreateRunLoopSource(
        kCFAllocatorDefault,
        state->event_tap,
        0
    );
    if (state->event_tap_source == NULL) {
        CFMachPortInvalidate(state->event_tap);
        CFRelease(state->event_tap);
        state->event_tap = NULL;
        return false;
    }
    atomic_store_explicit(&state->event_tap_invalidated, false, memory_order_release);
    atomic_store_explicit(&state->event_tap_thread_stop, false, memory_order_release);
    bool want_enabled = axonkey_should_enable_event_tap(state);
    atomic_store_explicit(&state->event_tap_desired_enabled, want_enabled, memory_order_release);
    CGEventTapEnable(state->event_tap, want_enabled);

    AxonkeyEventTapThreadStart handshake = {
        .state = state,
        .mutex = PTHREAD_MUTEX_INITIALIZER,
        .cond = PTHREAD_COND_INITIALIZER,
        .started = false,
    };
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_set_qos_class_np(&attr, QOS_CLASS_USER_INTERACTIVE, 0);
    int rc = pthread_create(&state->event_tap_thread, &attr, axonkey_event_tap_thread_main, &handshake);
    pthread_attr_destroy(&attr);
    if (rc != 0) {
        pthread_mutex_destroy(&handshake.mutex);
        pthread_cond_destroy(&handshake.cond);
        CGEventTapEnable(state->event_tap, false);
        CFMachPortInvalidate(state->event_tap);
        CFRelease(state->event_tap_source);
        state->event_tap_source = NULL;
        CFRelease(state->event_tap);
        state->event_tap = NULL;
        return false;
    }
    pthread_mutex_lock(&handshake.mutex);
    while (!handshake.started) {
        pthread_cond_wait(&handshake.cond, &handshake.mutex);
    }
    pthread_mutex_unlock(&handshake.mutex);
    pthread_mutex_destroy(&handshake.mutex);
    pthread_cond_destroy(&handshake.cond);
    state->event_tap_thread_running = true;
    return true;
}

static void axonkey_stop_event_filter(AxonkeyInputState *state) {
    if (state == NULL) {
        return;
    }
    atomic_store_explicit(&state->event_tap_desired_enabled, false, memory_order_release);
    atomic_store_explicit(&state->event_tap_thread_stop, true, memory_order_release);
    if (state->event_tap != NULL) {
        CGEventTapEnable(state->event_tap, false);
        CFMachPortInvalidate(state->event_tap);
    }
    if (state->event_tap_thread_running) {
        if (state->event_tap_run_loop != NULL) {
            CFRunLoopStop(state->event_tap_run_loop);
            CFRunLoopWakeUp(state->event_tap_run_loop);
        }
        pthread_join(state->event_tap_thread, NULL);
        state->event_tap_thread_running = false;
    }
    if (state->event_tap_run_loop != NULL) {
        CFRelease(state->event_tap_run_loop);
        state->event_tap_run_loop = NULL;
    }
    if (state->event_tap_source != NULL) {
        CFRelease(state->event_tap_source);
        state->event_tap_source = NULL;
    }
    if (state->event_tap != NULL) {
        CFRelease(state->event_tap);
        state->event_tap = NULL;
    }
    atomic_store_explicit(&state->event_tap_invalidated, false, memory_order_release);
    axonkey_clear_armed_events(state);
    state->active_usage_count = 0;
}

static void axonkey_emit(
    AxonkeyInputState *state,
    int event,
    uint32_t report_id,
    const uint8_t *bytes,
    size_t length,
    int code
) {
    if (state == NULL || state->callbacks == NULL || state->callbacks->on_event == NULL) {
        return;
    }
    state->callbacks->on_event(
        state->callbacks->context,
        event,
        report_id,
        bytes,
        length,
        code
    );
}

static bool axonkey_device_is_seized(AxonkeyInputState *state, IOHIDDeviceRef device) {
    return state->seized_devices != NULL && CFSetContainsValue(state->seized_devices, device);
}

static bool axonkey_device_is_monitored(AxonkeyInputState *state, IOHIDDeviceRef device) {
    return state->monitored_devices != NULL && CFSetContainsValue(state->monitored_devices, device);
}

static bool axonkey_event_tap_ready(const AxonkeyInputState *state) {
    if (state == NULL || state->event_tap == NULL ||
        atomic_load_explicit(&state->event_tap_invalidated, memory_order_acquire)) {
        return false;
    }
    if (state->event_tap_source == NULL) {
        return true;
    }
    return CFMachPortIsValid(state->event_tap);
}

static bool axonkey_can_use_hardware_modifier_mappings(const AxonkeyInputState *state) {
    return state != NULL && state->capture && state->modifier_mapping_count > 0 &&
        axonkey_event_tap_ready(state) && CFSetGetCount(state->seized_devices) == 0;
}

static int axonkey_capture_mode(AxonkeyInputState *state) {
    if (state == NULL || !state->capture) {
        return AXONKEY_CAPTURE_NONE;
    }
    int mode = AXONKEY_CAPTURE_NONE;
    if (CFSetGetCount(state->seized_devices) > 0) {
        mode = AXONKEY_CAPTURE_SEIZED;
    } else if (axonkey_event_tap_ready(state) && CFSetGetCount(state->monitored_devices) > 0) {
        mode = AXONKEY_CAPTURE_FILTERED;
    }
    // Hardware UserKeyMapping only takes effect when events flow through the
    // macOS HID event system (filtered mode). Never report it on SeizeDevice fallback.
    if (mode == AXONKEY_CAPTURE_FILTERED && state->modifier_mappings_active) {
        mode |= AXONKEY_CAPTURE_HARDWARE_MODIFIER_MAPPINGS;
    }
    return mode;
}

static void axonkey_try_modifier_mappings(AxonkeyInputState *state, CFAbsoluteTime now) {
    if (!axonkey_can_use_hardware_modifier_mappings(state)) {
        state->modifier_mappings_active = false;
        state->modifier_mapping_retry_at = 0;
        axonkey_emit(state, AXONKEY_EVENT_MODIFIER_MAPPINGS_CHANGED, 0, NULL, 0, 0);
        return;
    }
    state->modifier_mapping_attempt += 1;
    if (state->original_modifier_mappings == NULL) {
        state->original_modifier_mappings = CFDictionaryCreateMutable(
            kCFAllocatorDefault, 0, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    }
    axonkey_refresh_event_system_client(state);
    state->modifier_mappings_active = axonkey_apply_modifier_mappings(state);
    if (state->modifier_mappings_active) {
        state->modifier_mapping_retry_at = 0;
        axonkey_mapping_diagnostic(state, "ready", NULL, false);
    } else {
        state->modifier_mapping_retry_at = now + state->modifier_mapping_retry_delay;
        axonkey_mapping_diagnostic(state, "retry_scheduled", NULL, false);
        state->modifier_mapping_retry_delay = fmin(state->modifier_mapping_retry_delay * 2, 10.0);
    }
    axonkey_emit(state, AXONKEY_EVENT_MODIFIER_MAPPINGS_CHANGED, 0, NULL, 0,
        state->modifier_mappings_active ? 1 : 0);
}

static void axonkey_retry_modifier_mappings(AxonkeyInputState *state, CFAbsoluteTime now) {
    if (!axonkey_can_use_hardware_modifier_mappings(state) ||
        state->modifier_mapping_retry_at == 0 || now < state->modifier_mapping_retry_at ||
        CFSetGetCount(state->devices) == 0 || state->active_usage_count > 0) {
        return;
    }
    // Let the last unmodified key-up pass the event filter before changing the
    // mapping. Otherwise its software fallback could leave a modifier held.
    if (axonkey_has_unexpired_pending_events(state, now)) return;
    axonkey_try_modifier_mappings(state, now);
}

static void axonkey_device_matched(
    void *context,
    IOReturn result,
    void *sender,
    IOHIDDeviceRef device
) {
    (void)sender;
    AxonkeyInputState *state = context;
    if (state == NULL || device == NULL) {
        return;
    }
    if (result != kIOReturnSuccess) {
        axonkey_emit(state, AXONKEY_EVENT_BACKEND_ERROR, 0, NULL, 0, result);
        return;
    }
    CFSetAddValue(state->devices, device);

    axonkey_remove_unconfigured_modifier_mappings(state);

    int capture_mode = AXONKEY_CAPTURE_NONE;
    if (state->capture && !axonkey_device_is_seized(state, device)) {
        if (state->modifier_mapping_count > 0 && axonkey_event_tap_ready(state)) {
            if (state->event_tap_source != NULL && CFMachPortIsValid(state->event_tap)) {
                atomic_store_explicit(&state->event_tap_desired_enabled, true, memory_order_release);
                CGEventTapEnable(state->event_tap, true);
            }
            IOReturn monitor_result = IOHIDDeviceOpen(device, kIOHIDOptionsTypeNone);
            if (monitor_result == kIOReturnSuccess) {
                CFSetAddValue(state->monitored_devices, device);
            } else if (axonkey_capture_mode(state) == AXONKEY_CAPTURE_NONE) {
                axonkey_emit(state, AXONKEY_EVENT_BACKEND_ERROR, 0, NULL, 0, monitor_result);
            }
        } else {
            IOReturn open_result = IOHIDDeviceOpen(device, kIOHIDOptionsTypeSeizeDevice);
            if (open_result == kIOReturnSuccess) {
                CFSetAddValue(state->seized_devices, device);
            } else if (axonkey_event_tap_ready(state)) {
                if (state->event_tap_source != NULL && CFMachPortIsValid(state->event_tap)) {
                    atomic_store_explicit(&state->event_tap_desired_enabled, true, memory_order_release);
                    CGEventTapEnable(state->event_tap, true);
                }
                IOReturn monitor_result = IOHIDDeviceOpen(device, kIOHIDOptionsTypeNone);
                if (monitor_result == kIOReturnSuccess) {
                    CFSetAddValue(state->monitored_devices, device);
                } else if (axonkey_capture_mode(state) == AXONKEY_CAPTURE_NONE) {
                    axonkey_emit(state, AXONKEY_EVENT_BACKEND_ERROR, 0, NULL, 0, monitor_result);
                }
            } else if (axonkey_capture_mode(state) == AXONKEY_CAPTURE_NONE) {
                axonkey_emit(state, AXONKEY_EVENT_BACKEND_ERROR, 0, NULL, 0, open_result);
            }
        }
    }
    axonkey_sync_event_tap_enabled(state);

    if (axonkey_can_use_hardware_modifier_mappings(state)) {
        state->modifier_mapping_retry_delay = 0.25;
        state->modifier_mapping_attempt = 0;
        axonkey_try_modifier_mappings(state, CFAbsoluteTimeGetCurrent());
    } else if (state->modifier_mappings_active) {
        state->modifier_mappings_active = false;
        state->modifier_mapping_retry_at = 0;
    }

    capture_mode = axonkey_capture_mode(state);
    axonkey_emit(
        state,
        AXONKEY_EVENT_DEVICE_CONNECTED,
        0,
        NULL,
        0,
        capture_mode
    );
}

static void axonkey_device_removed(
    void *context,
    IOReturn result,
    void *sender,
    IOHIDDeviceRef device
) {
    (void)result;
    (void)sender;
    AxonkeyInputState *state = context;
    if (state == NULL || device == NULL) {
        return;
    }
    if (axonkey_device_is_seized(state, device)) {
        IOHIDDeviceClose(device, kIOHIDOptionsTypeNone);
        CFSetRemoveValue(state->seized_devices, device);
    }
    if (axonkey_device_is_monitored(state, device)) {
        IOHIDDeviceClose(device, kIOHIDOptionsTypeNone);
        CFSetRemoveValue(state->monitored_devices, device);
    }
    CFSetRemoveValue(state->devices, device);
    axonkey_sync_event_tap_enabled(state);
    if (CFSetGetCount(state->devices) == 0) {
        state->modifier_mappings_active = false;
        state->modifier_mapping_retry_at = 0;
        // Keep originals keyed by registry ID: a service that survives a
        // temporary disconnect still needs its original mapping restored.
        axonkey_mapping_diagnostic(state, "device_disconnected", NULL, false);
        axonkey_clear_armed_events(state);
        state->active_usage_count = 0;
        axonkey_emit(state, AXONKEY_EVENT_DEVICE_DISCONNECTED, 0, NULL, 0, 0);
    } else {
        axonkey_emit(
            state,
            AXONKEY_EVENT_DEVICE_CONNECTED,
            0,
            NULL,
            0,
            axonkey_capture_mode(state)
        );
    }
}

static void axonkey_input_report(
    void *context,
    IOReturn result,
    void *sender,
    IOHIDReportType type,
    uint32_t report_id,
    uint8_t *report,
    CFIndex report_length
) {
    (void)type;
    AxonkeyInputState *state = context;
    if (state == NULL || sender == NULL || report == NULL || report_length <= 0) {
        return;
    }
    if (result != kIOReturnSuccess) {
        axonkey_emit(state, AXONKEY_EVENT_BACKEND_ERROR, 0, NULL, 0, result);
        return;
    }
    IOHIDDeviceRef device = (IOHIDDeviceRef)sender;
    bool seized = axonkey_device_is_seized(state, device);
    bool monitored = axonkey_device_is_monitored(state, device);
    if (state->capture && !seized && !monitored) {
        return;
    }
    if (state->capture) {
        axonkey_arm_report_events(state, report_id, report, (size_t)report_length);
    }
    axonkey_emit(
        state,
        AXONKEY_EVENT_INPUT_REPORT,
        report_id,
        report,
        (size_t)report_length,
        0
    );
}

static void axonkey_close_seized_device(const void *value, void *context) {
    (void)context;
    IOHIDDeviceClose((IOHIDDeviceRef)value, kIOHIDOptionsTypeNone);
}

int axonkey_macos_input_run(
    const AxonkeyCallbacks *callbacks,
    bool capture,
    const AxonkeyHardwareModifierMapping *modifier_mappings,
    size_t modifier_mapping_count,
    const uint64_t *cleanup_modifier_mapping_sources,
    size_t cleanup_modifier_mapping_source_count,
    const char *target_serial,
    uint16_t vendor_id,
    uint16_t product_id,
    const AxonkeyNativeSource *sources,
    size_t source_count
) {
    if (callbacks == NULL || callbacks->should_stop == NULL || callbacks->on_event == NULL ||
        callbacks->decode_report == NULL || (source_count > 0 && sources == NULL) ||
        (modifier_mapping_count > 0 && modifier_mappings == NULL) ||
        (cleanup_modifier_mapping_source_count > 0 && cleanup_modifier_mapping_sources == NULL)) {
        return kIOReturnBadArgument;
    }

    @autoreleasepool {
        IOHIDManagerRef manager = IOHIDManagerCreate(kCFAllocatorDefault, kIOHIDOptionsTypeNone);
        if (manager == NULL) {
            return kIOReturnNoMemory;
        }
        CFMutableSetRef devices = CFSetCreateMutable(kCFAllocatorDefault, 0, &kCFTypeSetCallBacks);
        CFMutableSetRef seized_devices = CFSetCreateMutable(
            kCFAllocatorDefault,
            0,
            &kCFTypeSetCallBacks
        );
        CFMutableSetRef monitored_devices = CFSetCreateMutable(
            kCFAllocatorDefault,
            0,
            &kCFTypeSetCallBacks
        );
        if (devices == NULL || seized_devices == NULL || monitored_devices == NULL) {
            if (devices != NULL) CFRelease(devices);
            if (seized_devices != NULL) CFRelease(seized_devices);
            if (monitored_devices != NULL) CFRelease(monitored_devices);
            CFRelease(manager);
            return kIOReturnNoMemory;
        }

        AxonkeyInputState state = {
            .callbacks = callbacks,
            .capture = capture,
            .vendor_id = vendor_id,
            .product_id = product_id,
            .sources = sources,
            .source_count = source_count,
            .devices = devices,
            .seized_devices = seized_devices,
            .monitored_devices = monitored_devices,
            .modifier_mappings = capture ? modifier_mappings : NULL,
            .modifier_mapping_count = capture ? modifier_mapping_count : 0,
            .cleanup_modifier_mapping_sources = cleanup_modifier_mapping_sources,
            .cleanup_modifier_mapping_source_count = cleanup_modifier_mapping_source_count,
        };

        int vendor_value = vendor_id;
        int product_value = product_id;
        CFNumberRef vendor = CFNumberCreate(kCFAllocatorDefault, kCFNumberIntType, &vendor_value);
        CFNumberRef product = CFNumberCreate(kCFAllocatorDefault, kCFNumberIntType, &product_value);
        if (vendor == NULL || product == NULL) {
            if (vendor != NULL) CFRelease(vendor);
            if (product != NULL) CFRelease(product);
            CFRelease(monitored_devices);
            CFRelease(seized_devices);
            CFRelease(devices);
            CFRelease(manager);
            return kIOReturnNoMemory;
        }
        // Scope both report capture and hardware remapping to this physical remote.
        if (target_serial != NULL) {
            state.target_serial = CFStringCreateWithCString(
                kCFAllocatorDefault, target_serial, kCFStringEncodingUTF8);
            if (state.target_serial == NULL) {
                CFRelease(vendor);
                CFRelease(product);
                CFRelease(monitored_devices);
                CFRelease(seized_devices);
                CFRelease(devices);
                CFRelease(manager);
                return kIOReturnBadArgument;
            }
        }
        const void *keys[] = {CFSTR(kIOHIDVendorIDKey), CFSTR(kIOHIDProductIDKey), CFSTR(kIOHIDSerialNumberKey)};
        const void *values[] = {vendor, product, state.target_serial};
        CFDictionaryRef matching = CFDictionaryCreate(
            kCFAllocatorDefault,
            keys,
            values,
            state.target_serial == NULL ? 2 : 3,
            &kCFTypeDictionaryKeyCallBacks,
            &kCFTypeDictionaryValueCallBacks
        );
        if (vendor != NULL) CFRelease(vendor);
        if (product != NULL) CFRelease(product);
        if (matching == NULL) {
            if (state.target_serial != NULL) CFRelease(state.target_serial);
            CFRelease(monitored_devices);
            CFRelease(seized_devices);
            CFRelease(devices);
            CFRelease(manager);
            return kIOReturnNoMemory;
        }

        state.event_system_client = IOHIDEventSystemClientCreateSimpleClient(kCFAllocatorDefault);
        if (state.modifier_mapping_count > 0) {
            state.original_modifier_mappings = CFDictionaryCreateMutable(
                kCFAllocatorDefault,
                0,
                &kCFTypeDictionaryKeyCallBacks,
                &kCFTypeDictionaryValueCallBacks
            );
        }

        IOHIDManagerSetDeviceMatching(manager, matching);
        CFRelease(matching);
        IOHIDManagerRegisterDeviceMatchingCallback(manager, axonkey_device_matched, &state);
        IOHIDManagerRegisterDeviceRemovalCallback(manager, axonkey_device_removed, &state);
        IOHIDManagerRegisterInputReportCallback(manager, axonkey_input_report, &state);
        CFRunLoopRef run_loop = CFRunLoopGetCurrent();
        IOHIDManagerScheduleWithRunLoop(manager, run_loop, kCFRunLoopDefaultMode);
        if (capture) {
            axonkey_start_event_filter(&state);
        }

        IOReturn result = IOHIDManagerOpen(manager, kIOHIDOptionsTypeNone);
        if (result == kIOReturnSuccess) {
            axonkey_remove_unconfigured_modifier_mappings(&state);
            axonkey_emit(&state, AXONKEY_EVENT_BACKEND_READY, 0, NULL, 0, 0);
            CFAbsoluteTime next_tick_at = CFAbsoluteTimeGetCurrent() + 0.025;
            while (!callbacks->should_stop(callbacks->context)) {
                @autoreleasepool {
                    CFAbsoluteTime before = CFAbsoluteTimeGetCurrent();
                    CFTimeInterval wait_seconds = next_tick_at - before;
                    if (wait_seconds < 0.001) wait_seconds = 0.001;
                    if (wait_seconds > 0.025) wait_seconds = 0.025;
                    CFRunLoopRunInMode(kCFRunLoopDefaultMode, wait_seconds, true);
                    CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
                    if (now >= next_tick_at || now + 0.025 < next_tick_at) {
                        next_tick_at = now + 0.025;
                        if (state.capture && state.event_tap != NULL) {
                            bool want_enabled = axonkey_should_enable_event_tap(&state);
                            atomic_store_explicit(&state.event_tap_desired_enabled, want_enabled, memory_order_release);
                            bool needs_rebuild =
                                atomic_load_explicit(&state.event_tap_invalidated, memory_order_acquire) ||
                                !CFMachPortIsValid(state.event_tap);
                            if (!needs_rebuild && want_enabled && !CGEventTapIsEnabled(state.event_tap)) {
                                CGEventTapEnable(state.event_tap, true);
                                needs_rebuild = !CGEventTapIsEnabled(state.event_tap);
                            } else if (!needs_rebuild && !want_enabled && CGEventTapIsEnabled(state.event_tap)) {
                                CGEventTapEnable(state.event_tap, false);
                            }
                            if (needs_rebuild) {
                                axonkey_stop_event_filter(&state);
                                if (!axonkey_start_event_filter(&state)) {
                                    result = kIOReturnAborted;
                                    break;
                                }
                            }
                        }
                        axonkey_retry_modifier_mappings(&state, now);
                        axonkey_emit(&state, AXONKEY_EVENT_TICK, 0, NULL, 0, 0);
                    }
                }
            }
        }

        CFSetApplyFunction(seized_devices, axonkey_close_seized_device, NULL);
        CFSetRemoveAllValues(seized_devices);
        CFSetApplyFunction(monitored_devices, axonkey_close_seized_device, NULL);
        CFSetRemoveAllValues(monitored_devices);
        axonkey_restore_modifier_mappings(&state, true);
        axonkey_stop_event_filter(&state);
        IOHIDManagerUnscheduleFromRunLoop(manager, run_loop, kCFRunLoopDefaultMode);
        IOHIDManagerClose(manager, kIOHIDOptionsTypeNone);
        CFRelease(monitored_devices);
        CFRelease(seized_devices);
        CFRelease(devices);
        if (state.original_modifier_mappings != NULL) CFRelease(state.original_modifier_mappings);
        if (state.event_system_client != NULL) CFRelease(state.event_system_client);
        if (state.target_serial != NULL) CFRelease(state.target_serial);
        CFRelease(manager);
        return result;
    }
}

bool axonkey_macos_input_monitoring_granted(void) {
    return IOHIDCheckAccess(kIOHIDRequestTypeListenEvent) == kIOHIDAccessTypeGranted;
}

bool axonkey_macos_accessibility_granted(void) {
    return AXIsProcessTrusted();
}

bool axonkey_macos_request_input_monitoring(void) {
    return IOHIDRequestAccess(kIOHIDRequestTypeListenEvent);
}

bool axonkey_macos_request_accessibility(void) {
    const void *keys[] = {kAXTrustedCheckOptionPrompt};
    const void *values[] = {kCFBooleanTrue};
    CFDictionaryRef options = CFDictionaryCreate(
        kCFAllocatorDefault,
        keys,
        values,
        1,
        &kCFTypeDictionaryKeyCallBacks,
        &kCFTypeDictionaryValueCallBacks
    );
    bool trusted = AXIsProcessTrustedWithOptions(options);
    if (options != NULL) CFRelease(options);
    return trusted;
}

bool axonkey_macos_post_key(
    uint16_t code,
    bool down,
    uint64_t flags,
    bool autorepeat,
    bool modifier
) {
    // A HID-state source can copy the remote Home key's transient Fn flag into
    // an unrelated output key. A private source still supplies key-specific flags.
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (source == NULL) {
        return false;
    }
    CGEventFlags physical_flags = CGEventSourceFlagsState(kCGEventSourceStateHIDSystemState)
        & (kCGEventFlagMaskShift | kCGEventFlagMaskControl
           | kCGEventFlagMaskAlternate | kCGEventFlagMaskCommand
           | kCGEventFlagMaskAlphaShift);
    CGEventRef event = modifier
        ? CGEventCreate(source)
        : CGEventCreateKeyboardEvent(source, code, down);
    if (event != NULL && modifier) {
        CGEventSetType(event, kCGEventFlagsChanged);
        CGEventSetIntegerValueField(event, kCGKeyboardEventKeycode, code);
    }
    CFRelease(source);
    if (event == NULL) {
        return false;
    }
    CGEventSetIntegerValueField(
        event,
        kCGEventSourceUserData,
        AXONKEY_SYNTHETIC_EVENT_MARKER
    );
    CGEventFlags intrinsic_flags = CGEventGetFlags(event)
        & (kCGEventFlagMaskNumericPad | kCGEventFlagMaskSecondaryFn);
    CGEventSetFlags(event, physical_flags | intrinsic_flags | (CGEventFlags)flags);
    if (autorepeat) {
        CGEventSetIntegerValueField(event, kCGKeyboardEventAutorepeat, 1);
    }
    CGEventPost(kCGSessionEventTap, event);
    CFRelease(event);
    return true;
}

static bool axonkey_post_system_key_on_main(int kind, bool down) {
    @autoreleasepool {
        int edge = down ? NX_KEYDOWN : NX_KEYUP;
        int data1 = (kind << 16) | (edge << 8);
        NSEvent *event = [NSEvent otherEventWithType:NSEventTypeSystemDefined
                                            location:NSZeroPoint
                                       modifierFlags:0
                                           timestamp:[NSProcessInfo processInfo].systemUptime
                                        windowNumber:0
                                             context:nil
                                             subtype:8
                                               data1:data1
                                               data2:-1];
        CGEventRef cg_event = event.CGEvent;
        if (cg_event == NULL) {
            return false;
        }
        CGEventSetIntegerValueField(
            cg_event,
            kCGEventSourceUserData,
            AXONKEY_SYNTHETIC_EVENT_MARKER
        );
        CGEventPost(kCGHIDEventTap, cg_event);
        return true;
    }
}

bool axonkey_macos_post_system_key(int kind, bool down) {
    if ([NSThread isMainThread]) {
        return axonkey_post_system_key_on_main(kind, down);
    }
    // AppKit NSEvent must be constructed on the main thread; dispatch_async avoids
    // deadlocking when the main thread joins the HID worker during shutdown.
    dispatch_async(dispatch_get_main_queue(), ^{
        axonkey_post_system_key_on_main(kind, down);
    });
    return true;
}

bool axonkey_macos_post_text(const uint16_t *text, size_t length) {
    if (text == NULL || length == 0) {
        return false;
    }
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (source == NULL) {
        return false;
    }
    const size_t chunk_size = 20;
    for (size_t offset = 0; offset < length;) {
        size_t count = length - offset;
        if (count > chunk_size) count = chunk_size;
        // Keep a UTF-16 surrogate pair in the same keyboard event.
        if (offset + count < length && text[offset + count - 1] >= 0xD800 &&
            text[offset + count - 1] <= 0xDBFF) count--;
        CGEventRef down = CGEventCreateKeyboardEvent(source, 0, true);
        CGEventRef up = CGEventCreateKeyboardEvent(source, 0, false);
        if (down == NULL || up == NULL) {
            if (down != NULL) CFRelease(down);
            if (up != NULL) CFRelease(up);
            CFRelease(source);
            return false;
        }
        CGEventSetIntegerValueField(
            down,
            kCGEventSourceUserData,
            AXONKEY_SYNTHETIC_EVENT_MARKER
        );
        CGEventSetIntegerValueField(
            up,
            kCGEventSourceUserData,
            AXONKEY_SYNTHETIC_EVENT_MARKER
        );
        CGEventSetFlags(down, 0);
        CGEventSetFlags(up, 0);
        CGEventKeyboardSetUnicodeString(down, count, (const UniChar *)(text + offset));
        CGEventKeyboardSetUnicodeString(up, count, (const UniChar *)(text + offset));
        CGEventPost(kCGHIDEventTap, down);
        CGEventPost(kCGHIDEventTap, up);
        CFRelease(down);
        CFRelease(up);
        offset += count;
    }
    CFRelease(source);
    return true;
}

// Use discrete line events, matching one physical wheel notch per action.
bool axonkey_macos_post_wheel(int32_t vertical, int32_t horizontal) {
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (source == NULL) return false;
    CGEventRef event = CGEventCreateScrollWheelEvent(source, kCGScrollEventUnitLine, 2,
                                                   vertical, horizontal);
    CFRelease(source);
    if (event == NULL) return false;
    CGEventSetIntegerValueField(event, kCGEventSourceUserData, AXONKEY_SYNTHETIC_EVENT_MARKER);
    CGEventPost(kCGHIDEventTap, event);
    CFRelease(event);
    return true;
}

bool axonkey_macos_post_wheel_pixels(int32_t vertical, int32_t horizontal) {
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (source == NULL) return false;
    CGEventRef event = CGEventCreateScrollWheelEvent(source, kCGScrollEventUnitPixel, 2,
                                                   vertical, horizontal);
    CFRelease(source);
    if (event == NULL) return false;
    CGEventSetIntegerValueField(event, kCGEventSourceUserData, AXONKEY_SYNTHETIC_EVENT_MARKER);
    CGEventPost(kCGHIDEventTap, event);
    CFRelease(event);
    return true;
}

static CGPoint axonkey_clamp_point_to_active_displays(CGPoint point) {
    CGDirectDisplayID displays[16];
    uint32_t count = 0;
    if (CGGetDisplaysWithPoint(point, 16, displays, &count) == kCGErrorSuccess && count > 0) {
        return point;
    }
    count = 0;
    if (CGGetActiveDisplayList(16, displays, &count) != kCGErrorSuccess || count == 0) {
        return point;
    }
    CGPoint best = point;
    CGFloat best_dist_sq = CGFLOAT_MAX;
    for (uint32_t i = 0; i < count; i++) {
        CGRect bounds = CGDisplayBounds(displays[i]);
        if (bounds.size.width <= 0.0 || bounds.size.height <= 0.0) continue;
        CGFloat min_x = CGRectGetMinX(bounds);
        CGFloat min_y = CGRectGetMinY(bounds);
        CGFloat max_x = CGRectGetMaxX(bounds) - 1.0;
        CGFloat max_y = CGRectGetMaxY(bounds) - 1.0;
        CGFloat cx = fmin(fmax(point.x, min_x), max_x);
        CGFloat cy = fmin(fmax(point.y, min_y), max_y);
        CGFloat dx = point.x - cx;
        CGFloat dy = point.y - cy;
        CGFloat dist_sq = dx * dx + dy * dy;
        if (dist_sq < best_dist_sq) {
            best_dist_sq = dist_sq;
            best = CGPointMake(cx, cy);
        }
    }
    return best;
}

static void axonkey_mouse_move_type_for_buttons(
    uint32_t held_buttons,
    CGEventType *event_type,
    CGMouseButton *mouse_button
) {
    if ((held_buttons & 1u) != 0) {
        *event_type = kCGEventLeftMouseDragged;
        *mouse_button = kCGMouseButtonLeft;
    } else if ((held_buttons & 2u) != 0) {
        *event_type = kCGEventRightMouseDragged;
        *mouse_button = kCGMouseButtonRight;
    } else if ((held_buttons & 4u) != 0) {
        *event_type = kCGEventOtherMouseDragged;
        *mouse_button = kCGMouseButtonCenter;
    } else {
        *event_type = kCGEventMouseMoved;
        *mouse_button = kCGMouseButtonLeft;
    }
}

bool axonkey_macos_post_mouse_button(int button, bool down) {
    CGEventType event_type;
    switch (button) {
        case kCGMouseButtonLeft:
            event_type = down ? kCGEventLeftMouseDown : kCGEventLeftMouseUp;
            break;
        case kCGMouseButtonRight:
            event_type = down ? kCGEventRightMouseDown : kCGEventRightMouseUp;
            break;
        case kCGMouseButtonCenter:
        case 3:
        case 4:
            event_type = down ? kCGEventOtherMouseDown : kCGEventOtherMouseUp;
            break;
        default: return false;
    }
    CGEventRef current = CGEventCreate(NULL);
    if (current == NULL) return false;
    CGPoint location = CGEventGetLocation(current);
    CFRelease(current);

    static CFAbsoluteTime last_down_time = 0;
    static int last_down_button = -1;
    static CGPoint last_down_location = {0, 0};
    static int64_t click_state = 1;
    if (down) {
        CFAbsoluteTime now = CFAbsoluteTimeGetCurrent();
        CGFloat dist_x = fabs(location.x - last_down_location.x);
        CGFloat dist_y = fabs(location.y - last_down_location.y);
        if (button == last_down_button && (now - last_down_time) <= 0.5 && dist_x <= 5.0 && dist_y <= 5.0) {
            click_state = click_state < 3 ? click_state + 1 : 1;
        } else {
            click_state = 1;
        }
        last_down_time = now;
        last_down_button = button;
        last_down_location = location;
    }

    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (source == NULL) return false;
    CGEventRef event = CGEventCreateMouseEvent(source, event_type, location, (CGMouseButton)button);
    CFRelease(source);
    if (event == NULL) return false;
    CGEventSetIntegerValueField(event, kCGMouseEventClickState, click_state);
    CGEventSetIntegerValueField(event, kCGEventSourceUserData, AXONKEY_SYNTHETIC_EVENT_MARKER);
    CGEventPost(kCGHIDEventTap, event);
    CFRelease(event);
    return true;
}

bool axonkey_macos_post_mouse_click(int button) {
    CGEventType down_type, up_type;
    switch (button) {
        case kCGMouseButtonLeft:
            down_type = kCGEventLeftMouseDown;
            up_type = kCGEventLeftMouseUp;
            break;
        case kCGMouseButtonRight:
            down_type = kCGEventRightMouseDown;
            up_type = kCGEventRightMouseUp;
            break;
        case kCGMouseButtonCenter:
        case 3:
        case 4:
            down_type = kCGEventOtherMouseDown;
            up_type = kCGEventOtherMouseUp;
            break;
        default: return false;
    }
    CGEventRef current = CGEventCreate(NULL);
    if (current == NULL) return false;
    CGPoint location = CGEventGetLocation(current);
    CFRelease(current);
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (source == NULL) return false;
    CGEventRef down = CGEventCreateMouseEvent(source, down_type, location, (CGMouseButton)button);
    CGEventRef up = CGEventCreateMouseEvent(source, up_type, location, (CGMouseButton)button);
    CFRelease(source);
    if (down == NULL || up == NULL) {
        if (down != NULL) CFRelease(down);
        if (up != NULL) CFRelease(up);
        return false;
    }
    CGEventSetIntegerValueField(down, kCGMouseEventClickState, 1);
    CGEventSetIntegerValueField(up, kCGMouseEventClickState, 1);
    CGEventSetIntegerValueField(down, kCGEventSourceUserData, AXONKEY_SYNTHETIC_EVENT_MARKER);
    CGEventSetIntegerValueField(up, kCGEventSourceUserData, AXONKEY_SYNTHETIC_EVENT_MARKER);
    CGEventPost(kCGHIDEventTap, down);
    CGEventPost(kCGHIDEventTap, up);
    CFRelease(down);
    CFRelease(up);
    return true;
}

static bool axonkey_post_relative_mouse_move(
    int32_t dx,
    int32_t dy,
    uint32_t held_buttons,
    bool clamp_to_displays
) {
    CGEventRef current = CGEventCreate(NULL);
    if (current == NULL) return false;
    CGPoint location = CGEventGetLocation(current);
    CFRelease(current);
    location.x += (CGFloat)dx;
    location.y += (CGFloat)dy;
    if (clamp_to_displays) {
        location = axonkey_clamp_point_to_active_displays(location);
    }
    CGEventType event_type = kCGEventMouseMoved;
    CGMouseButton mouse_button = kCGMouseButtonLeft;
    axonkey_mouse_move_type_for_buttons(held_buttons, &event_type, &mouse_button);
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (source == NULL) return false;
    CGEventRef event = CGEventCreateMouseEvent(source, event_type, location, mouse_button);
    CFRelease(source);
    if (event == NULL) return false;
    CGEventSetIntegerValueField(event, kCGMouseEventDeltaX, dx);
    CGEventSetIntegerValueField(event, kCGMouseEventDeltaY, dy);
    CGEventSetIntegerValueField(event, kCGEventSourceUserData, AXONKEY_SYNTHETIC_EVENT_MARKER);
    CGEventPost(kCGHIDEventTap, event);
    CFRelease(event);
    return true;
}

bool axonkey_macos_post_mouse_move_with_buttons(int32_t dx, int32_t dy, uint32_t held_buttons) {
    return axonkey_post_relative_mouse_move(dx, dy, held_buttons, true);
}

bool axonkey_macos_post_mouse_move(int32_t dx, int32_t dy) {
    return axonkey_post_relative_mouse_move(dx, dy, 0, false);
}

bool axonkey_macos_post_absolute_mouse_move_with_buttons(
    uint16_t abs_x,
    uint16_t abs_y,
    uint32_t held_buttons
) {
    CGRect bounds = CGDisplayBounds(CGMainDisplayID());
    if (bounds.size.width <= 0.0 || bounds.size.height <= 0.0) return false;
    CGFloat max_x = bounds.size.width > 1.0 ? bounds.size.width - 1.0 : 0.0;
    CGFloat max_y = bounds.size.height > 1.0 ? bounds.size.height - 1.0 : 0.0;
    CGPoint location = CGPointMake(
        CGRectGetMinX(bounds) + ((CGFloat)abs_x / 65535.0) * max_x,
        CGRectGetMinY(bounds) + ((CGFloat)abs_y / 65535.0) * max_y
    );
    CGEventType event_type = kCGEventMouseMoved;
    CGMouseButton mouse_button = kCGMouseButtonLeft;
    axonkey_mouse_move_type_for_buttons(held_buttons, &event_type, &mouse_button);
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStatePrivate);
    if (source == NULL) return false;
    CGEventRef event = CGEventCreateMouseEvent(source, event_type, location, mouse_button);
    CFRelease(source);
    if (event == NULL) return false;
    CGEventSetIntegerValueField(event, kCGEventSourceUserData, AXONKEY_SYNTHETIC_EVENT_MARKER);
    CGEventPost(kCGHIDEventTap, event);
    CFRelease(event);
    return true;
}

bool axonkey_macos_post_absolute_mouse_move(uint16_t abs_x, uint16_t abs_y) {
    return axonkey_macos_post_absolute_mouse_move_with_buttons(abs_x, abs_y, 0);
}

// Independent mouse capture: no HID device or remote capture session required.
typedef struct {
    void *context;
    bool (*should_stop)(void *);
    bool (*is_active)(void *);
    void (*on_ready)(void *, bool);
    void (*on_reset)(void *);
    bool (*on_scroll)(void *, double, double, double, double, double, double, double, double);
    bool (*on_button)(void *, int32_t, bool, double, double, double, double, double, double);
    CFMachPortRef tap;
    bool tap_invalidated;
} AxonkeyMouseCapture;

static CGRect axonkey_display_bounds_for_point(CGPoint point) {
    CGDirectDisplayID displays[16];
    uint32_t count = 0;
    if (CGGetDisplaysWithPoint(point, 16, displays, &count) == kCGErrorSuccess && count > 0) {
        return CGDisplayBounds(displays[0]);
    }

    // A point exactly on a display boundary may not match
    // CGGetDisplaysWithPoint. Fall back to the nearest active display so
    // edge clicks still get the correct coordinate space.
    count = 0;
    if (CGGetActiveDisplayList(16, displays, &count) != kCGErrorSuccess || count == 0) {
        return CGRectZero;
    }
    CGRect nearest = CGRectZero;
    CGFloat nearest_distance = CGFLOAT_MAX;
    for (uint32_t index = 0; index < count; index++) {
        CGRect candidate = CGDisplayBounds(displays[index]);
        CGFloat dx = point.x < CGRectGetMinX(candidate) ? CGRectGetMinX(candidate) - point.x
            : point.x > CGRectGetMaxX(candidate) ? point.x - CGRectGetMaxX(candidate) : 0;
        CGFloat dy = point.y < CGRectGetMinY(candidate) ? CGRectGetMinY(candidate) - point.y
            : point.y > CGRectGetMaxY(candidate) ? point.y - CGRectGetMaxY(candidate) : 0;
        CGFloat distance = dx * dx + dy * dy;
        if (distance < nearest_distance) {
            nearest_distance = distance;
            nearest = candidate;
        }
    }
    return nearest;
}

// Discrete wheel ticks must not wait for accelerated fractional line deltas
// to reach one. Continuous devices retain pixel accumulation for fine motion.
static double axonkey_mouse_scroll_amount(CGEventRef event, CGEventField lines,
                                         CGEventField fixed, CGEventField points) {
    if (CGEventGetIntegerValueField(event, kCGScrollWheelEventIsContinuous)) {
        return CGEventGetDoubleValueField(event, points) / 10.0;
    }
    int64_t ticks = CGEventGetIntegerValueField(event, lines);
    return ticks != 0 ? (double)ticks : CGEventGetDoubleValueField(event, fixed);
}

static CGEventRef axonkey_mouse_callback(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *context) {
    (void)proxy;
    AxonkeyMouseCapture *capture = context;
    if (capture == NULL) return event;
    if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
        if (capture->on_reset != NULL) {
            capture->on_reset(capture->context);
        }
        if (capture->tap != NULL && CFMachPortIsValid(capture->tap)) {
            if (capture->is_active == NULL || capture->is_active(capture->context)) {
                CGEventTapEnable(capture->tap, true);
            }
        } else {
            capture->tap_invalidated = true;
        }
        return event;
    }
    if (capture->is_active != NULL && !capture->is_active(capture->context)) return event;
    if (CGEventGetIntegerValueField(event, kCGEventSourceUserData) == AXONKEY_SYNTHETIC_EVENT_MARKER) return event;
    CGPoint point = CGEventGetLocation(event);
    CGRect bounds = axonkey_display_bounds_for_point(point);
    if (type == kCGEventLeftMouseDown || type == kCGEventLeftMouseUp || type == kCGEventRightMouseDown || type == kCGEventRightMouseUp || type == kCGEventOtherMouseDown || type == kCGEventOtherMouseUp) {
        int64_t button_number = CGEventGetIntegerValueField(event, kCGMouseEventButtonNumber);
        // Quartz uses 0/1/2 for left/right/center. Keep the raw number so
        // Rust can log and pass through side buttons (3 and above) explicitly.
        bool consumed = capture->on_button(capture->context,
            (int32_t)button_number,
            type == kCGEventLeftMouseDown || type == kCGEventRightMouseDown || type == kCGEventOtherMouseDown, point.x, point.y,
            CGRectGetMinX(bounds), CGRectGetMinY(bounds), CGRectGetMaxX(bounds), CGRectGetMaxY(bounds));
        return consumed ? NULL : event;
    }
    double vertical = 0, horizontal = 0;
    if (type == kCGEventScrollWheel) {
        vertical = axonkey_mouse_scroll_amount(event, kCGScrollWheelEventDeltaAxis1,
            kCGScrollWheelEventFixedPtDeltaAxis1, kCGScrollWheelEventPointDeltaAxis1);
        horizontal = axonkey_mouse_scroll_amount(event, kCGScrollWheelEventDeltaAxis2,
            kCGScrollWheelEventFixedPtDeltaAxis2, kCGScrollWheelEventPointDeltaAxis2);
    }
    bool consumed = capture->on_scroll(capture->context, point.x, point.y,
        CGRectGetMinX(bounds), CGRectGetMinY(bounds), CGRectGetMaxX(bounds), CGRectGetMaxY(bounds), vertical, horizontal);
    return consumed && type == kCGEventScrollWheel ? NULL : event;
}

// Only events whose own location the handlers read are tapped. Pointer moves
// carry no scroll delta, and each handler recomputes the edge from the event it
// is processing, so tapping kCGEventMouseMoved would only route the whole
// pointer stream through the session tap.
static CGEventMask AxonkeyMouseEventMask(void) {
    return CGEventMaskBit(kCGEventScrollWheel)
        | CGEventMaskBit(kCGEventLeftMouseDown) | CGEventMaskBit(kCGEventLeftMouseUp)
        | CGEventMaskBit(kCGEventRightMouseDown) | CGEventMaskBit(kCGEventRightMouseUp)
        | CGEventMaskBit(kCGEventOtherMouseDown) | CGEventMaskBit(kCGEventOtherMouseUp);
}

bool axonkey_macos_mouse_run(void *context, bool (*should_stop)(void *), bool (*is_active)(void *),
    void (*on_ready)(void *, bool), void (*on_reset)(void *),
    bool (*on_scroll)(void *, double, double, double, double, double, double, double, double),
    bool (*on_button)(void *, int32_t, bool, double, double, double, double, double, double)) {
    if (should_stop == NULL || on_ready == NULL || on_scroll == NULL || on_button == NULL) {
        return false;
    }
    @autoreleasepool {
        if (!AXIsProcessTrusted() || !CGPreflightListenEventAccess()) return false;
        AxonkeyMouseCapture capture = { context, should_stop, is_active, on_ready, on_reset, on_scroll, on_button, NULL, false };
        capture.tap = CGEventTapCreate(kCGSessionEventTap, kCGHeadInsertEventTap, kCGEventTapOptionDefault,
            AxonkeyMouseEventMask(), axonkey_mouse_callback, &capture);
        if (capture.tap == NULL) return false;
        CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, capture.tap, 0);
        if (source == NULL) {
            CFMachPortInvalidate(capture.tap);
            CFRelease(capture.tap);
            return false;
        }
        CFRunLoopRef loop = CFRunLoopGetCurrent();
        CFRunLoopAddSource(loop, source, kCFRunLoopCommonModes);
        bool want_active = is_active == NULL || is_active(context);
        CGEventTapEnable(capture.tap, want_active);
        on_ready(context, true);
        bool healthy = true;
        while (!should_stop(context)) {
            @autoreleasepool {
                CFRunLoopRunInMode(kCFRunLoopDefaultMode, 0.02, false);
                if (capture.tap_invalidated || !CFMachPortIsValid(capture.tap)) {
                    healthy = false;
                    break;
                }
                want_active = is_active == NULL || is_active(context);
                if (want_active) {
                    if (!CGEventTapIsEnabled(capture.tap)) {
                        if (capture.on_reset != NULL) {
                            capture.on_reset(context);
                        }
                        CGEventTapEnable(capture.tap, true);
                        if (!CGEventTapIsEnabled(capture.tap)) {
                            healthy = false;
                            break;
                        }
                    }
                } else if (CGEventTapIsEnabled(capture.tap)) {
                    CGEventTapEnable(capture.tap, false);
                    if (capture.on_reset != NULL) {
                        capture.on_reset(context);
                    }
                }
            }
        }
        on_ready(context, false);
        CGEventTapEnable(capture.tap, false);
        CFMachPortInvalidate(capture.tap);
        CFRunLoopRemoveSource(loop, source, kCFRunLoopCommonModes);
        CFRelease(source);
        CFRelease(capture.tap);
        return healthy;
    }
}
