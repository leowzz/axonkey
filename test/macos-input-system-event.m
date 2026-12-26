#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <objc/runtime.h>
#import <pthread.h>

static CGEventRef captured_posted_event = NULL;
static CGEventRef previous_posted_event = NULL;
static int posted_event_count = 0;
static CGEventTapLocation captured_posted_tap = kCGAnnotatedSessionEventTap;
static void CaptureEventPost(CGEventTapLocation tap, CGEventRef event);
static bool simulate_held_secondary_fn = false;

static CGEventRef CreateKeyboardEvent(CGEventSourceRef source, CGKeyCode key, bool down) {
    CGEventRef event = CGEventCreateKeyboardEvent(source, key, down);
    if (event && simulate_held_secondary_fn &&
        CGEventSourceGetSourceStateID(source) == kCGEventSourceStateHIDSystemState) {
        CGEventSetFlags(event, CGEventGetFlags(event) | kCGEventFlagMaskSecondaryFn);
    }
    return event;
}

#define CGEventPost CaptureEventPost
#define CGEventCreateKeyboardEvent CreateKeyboardEvent
#import "../src-tauri/native/macos_input.m"
#undef CGEventCreateKeyboardEvent
#undef CGEventPost

typedef struct {
    const uint64_t *usages;
    size_t count;
    size_t calls;
    bool valid;
} ReportFixture;

static size_t DecodeReportFixture(
    void *context, uint32_t report_id, const uint8_t *bytes, size_t length,
    uint64_t *usages, size_t capacity
) {
    (void)report_id;
    (void)bytes;
    (void)length;
    ReportFixture *fixture = context;
    fixture->calls++;
    if (!fixture->valid || fixture->count > capacity) return SIZE_MAX;
    if (fixture->count > 0) memcpy(usages, fixture->usages, fixture->count * sizeof(uint64_t));
    return fixture->count;
}

static const AxonkeyNativeSource report_sources[] = {
    {0x000000070000003e, AXONKEY_NATIVE_EVENT_KEYBOARD, 96, AXONKEY_SOURCE_FILTER_FN},
    {0x0000000700000035, AXONKEY_NATIVE_EVENT_KEYBOARD, 50, 0},
    {0x0000000700000066, AXONKEY_NATIVE_EVENT_KEYBOARD, 90, AXONKEY_SOURCE_FILTER_ESCAPE},
};

static AxonkeyInputState NewReportState(const AxonkeyCallbacks *callbacks) {
    return (AxonkeyInputState){
        .callbacks = callbacks,
        .event_tap = (CFMachPortRef)1,
        .sources = report_sources,
        .source_count = sizeof(report_sources) / sizeof(report_sources[0]),
    };
}

static void CaptureEventPost(CGEventTapLocation tap, CGEventRef event) {
    posted_event_count++;
    if (previous_posted_event != NULL) CFRelease(previous_posted_event);
    previous_posted_event = captured_posted_event == NULL ? NULL : CGEventCreateCopy(captured_posted_event);
    captured_posted_tap = tap;
    if (captured_posted_event != NULL) {
        CFRelease(captured_posted_event);
    }
    captured_posted_event = CGEventCreateCopy(event);
}

typedef struct {
    CGEventRef event;
    bool described;
    int kind;
    int code;
    bool down;
} DescribeEventContext;

static id RejectEventWithCGEvent(id self, SEL command, CGEventRef event) {
    (void)self;
    (void)command;
    (void)event;
    return nil;
}

static void *DescribeEvent(void *raw_context) {
    DescribeEventContext *context = raw_context;
    context->described = axonkey_describe_cg_event(
        (CGEventType)NX_SYSDEFINED,
        context->event,
        &context->kind,
        &context->code,
        &context->down
    );
    return NULL;
}

static CGEventRef CreateSystemEvent(int code, int edge) {
    int data1 = (code << 16) | (edge << 8);
    NSEvent *event = [NSEvent otherEventWithType:NSEventTypeSystemDefined
                                        location:NSZeroPoint
                                   modifierFlags:0
                                       timestamp:[NSProcessInfo processInfo].systemUptime
                                    windowNumber:0
                                         context:nil
                                         subtype:NX_SUBTYPE_AUX_CONTROL_BUTTONS
                                           data1:data1
                                           data2:-1];
    return CGEventCreateCopy(event.CGEvent);
}

static int CheckSystemEvent(int expected_code, int edge) {
    DescribeEventContext context = {
        .event = CreateSystemEvent(expected_code, edge),
    };
    if (context.event == NULL) {
        fputs("failed to create system event\n", stderr);
        return 1;
    }

    pthread_t thread;
    int create_result = pthread_create(&thread, NULL, DescribeEvent, &context);
    int join_result = create_result == 0 ? pthread_join(thread, NULL) : create_result;
    CFRelease(context.event);
    if (create_result != 0 || join_result != 0) {
        fputs("failed to run event parser thread\n", stderr);
        return 1;
    }
    bool expected_down = edge == NX_KEYDOWN;
    if (!context.described || context.kind != AXONKEY_NATIVE_EVENT_SYSTEM ||
        context.code != expected_code || context.down != expected_down) {
        fprintf(
            stderr,
            "unexpected system event: described=%d kind=%d code=%d down=%d\n",
            context.described,
            context.kind,
            context.code,
            context.down
        );
        return 1;
    }
    return 0;
}

static int CheckModifierEvent(uint16_t code, CGEventFlags down_flags, bool down) {
    const CGEventFlags flags = down ? down_flags : 0;
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
    CGEventRef reference = CGEventCreateKeyboardEvent(source, code, down);
    CFRelease(source);
    CGEventFlags expected_flags = (
        CGEventGetFlags(reference)
        & (kCGEventFlagMaskNumericPad | kCGEventFlagMaskSecondaryFn)
    ) | flags;
    CFRelease(reference);
    if (!axonkey_macos_post_key(code, down, flags, false, true) || captured_posted_event == NULL) {
        fputs("failed to post modifier event\n", stderr);
        return 1;
    }
    CGEventType type = CGEventGetType(captured_posted_event);
    int64_t actual_code = CGEventGetIntegerValueField(
        captured_posted_event,
        kCGKeyboardEventKeycode
    );
    CGEventFlags actual_flags = CGEventGetFlags(captured_posted_event);
    if (captured_posted_tap != kCGSessionEventTap ||
        type != kCGEventFlagsChanged || actual_code != code ||
        actual_flags != expected_flags) {
        fprintf(
            stderr,
            "unexpected modifier event: tap=%u type=%u code=%lld flags=0x%llx\n",
            (unsigned int)captured_posted_tap,
            (unsigned int)type,
            (long long)actual_code,
            (unsigned long long)actual_flags
        );
        return 1;
    }
    return 0;
}

static int CheckControlRightArrowEvent(bool down) {
    const CGEventFlags flags = kCGEventFlagMaskControl | NX_DEVICELCTLKEYMASK;
    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
    CGEventRef reference = CGEventCreateKeyboardEvent(source, 124, down);
    CFRelease(source);
    CGEventFlags expected_flags = (
        CGEventGetFlags(reference)
        & (kCGEventFlagMaskNumericPad | kCGEventFlagMaskSecondaryFn)
    ) | flags;
    CFRelease(reference);
    if (!axonkey_macos_post_key(124, down, flags, false, false) || captured_posted_event == NULL) {
        fputs("failed to post Control-Right Arrow event\n", stderr);
        return 1;
    }
    CGEventType expected_type = down ? kCGEventKeyDown : kCGEventKeyUp;
    CGEventType type = CGEventGetType(captured_posted_event);
    int64_t code = CGEventGetIntegerValueField(
        captured_posted_event,
        kCGKeyboardEventKeycode
    );
    CGEventFlags actual_flags = CGEventGetFlags(captured_posted_event);
    if (captured_posted_tap != kCGSessionEventTap || type != expected_type ||
        code != 124 || actual_flags != expected_flags) {
        fprintf(
            stderr,
            "unexpected Control-Right Arrow event: tap=%u type=%u code=%lld flags=0x%llx\n",
            (unsigned int)captured_posted_tap,
            (unsigned int)type,
            (long long)code,
            (unsigned long long)actual_flags
        );
        return 1;
    }
    return 0;
}

static int CheckPasteShortcutWithHeldSecondaryFn(bool mapped_fn) {
    CGEventFlags expected = kCGEventFlagMaskCommand | (mapped_fn ? kCGEventFlagMaskSecondaryFn : 0);
    simulate_held_secondary_fn = true;
    bool posted = axonkey_macos_post_key(9, true, expected, false, false);
    simulate_held_secondary_fn = false;
    if (!posted || captured_posted_event == NULL || CGEventGetType(captured_posted_event) != kCGEventKeyDown) {
        fputs("failed to post paste shortcut\n", stderr);
        return 1;
    }
    CGEventFlags flags = CGEventGetFlags(captured_posted_event);
    if ((flags & (kCGEventFlagMaskCommand | kCGEventFlagMaskSecondaryFn)) != expected) {
        fprintf(stderr, "unexpected paste shortcut flags: 0x%llx\n", (unsigned long long)flags);
        return 1;
    }
    return 0;
}

static bool MappingHasDestination(CFArrayRef mappings, uint64_t source, uint64_t destination) {
    if (mappings == NULL) {
        return false;
    }
    for (CFIndex index = 0; index < CFArrayGetCount(mappings); index += 1) {
        CFTypeRef value = CFArrayGetValueAtIndex(mappings, index);
        uint64_t actual_source = 0;
        if (!axonkey_mapping_get_source(value, &actual_source) || actual_source != source) {
            continue;
        }
        CFTypeRef destination_value = CFDictionaryGetValue(
            (CFDictionaryRef)value,
            CFSTR("HIDKeyboardModifierMappingDst")
        );
        uint64_t actual_destination = 0;
        return axonkey_cf_number_get_u64(destination_value, &actual_destination) &&
            actual_destination == destination;
    }
    return false;
}

static int CheckModifierMappingReplacementAndRestore(void) {
    const uint64_t voice = 0x000000070000003E;
    const uint64_t menu = 0x0000000700000065;
    const uint64_t television = 0x0000000700000035;
    const uint64_t function = 0x000000FF00000003;
    const uint64_t right_control = 0x00000007000000E4;
    const uint64_t right_option = 0x00000007000000E6;
    const uint64_t space = 0x000000070000002C;
    const uint64_t power = 0x0000000700000066;
    const uint64_t f20 = 0x000000070000006F;
    const AxonkeyHardwareModifierMapping requested[] = {
        {.source = voice, .destination = function},
        {.source = menu, .destination = right_control},
        {.source = power, .destination = f20},
    };
    AxonkeyInputState state = {
        .modifier_mappings = requested,
        .modifier_mapping_count = sizeof(requested) / sizeof(requested[0]),
    };
    CFMutableArrayRef current = CFArrayCreateMutable(
        kCFAllocatorDefault,
        0,
        &kCFTypeArrayCallBacks
    );
    CFDictionaryRef old_voice = axonkey_create_usage_mapping(voice, right_option);
    CFDictionaryRef old_menu = axonkey_create_usage_mapping(menu, space);
    CFDictionaryRef unrelated = axonkey_create_usage_mapping(television, space);
    if (current == NULL || old_voice == NULL || old_menu == NULL || unrelated == NULL) {
        if (current != NULL) CFRelease(current);
        if (old_voice != NULL) CFRelease(old_voice);
        if (old_menu != NULL) CFRelease(old_menu);
        if (unrelated != NULL) CFRelease(unrelated);
        fputs("failed to create modifier mapping fixtures\n", stderr);
        return 1;
    }
    CFArrayAppendValue(current, old_voice);
    CFArrayAppendValue(current, old_menu);
    CFArrayAppendValue(current, unrelated);
    CFRelease(old_voice);
    CFRelease(old_menu);
    CFRelease(unrelated);

    CFMutableArrayRef originals = axonkey_copy_original_modifier_mappings(&state, current);
    CFMutableArrayRef replacements = axonkey_create_modifier_mappings(&state);
    CFMutableArrayRef desired = axonkey_copy_replacing_modifier_mappings(
        &state,
        current,
        replacements
    );
    CFMutableArrayRef restored = axonkey_copy_replacing_modifier_mappings(
        &state,
        desired,
        originals
    );
    bool valid = originals != NULL && CFArrayGetCount(originals) == 2 &&
        desired != NULL && CFArrayGetCount(desired) == 4 &&
        MappingHasDestination(desired, power, f20) &&
        MappingHasDestination(desired, voice, function) &&
        MappingHasDestination(desired, menu, right_control) &&
        MappingHasDestination(desired, television, space) &&
        restored != NULL && CFArrayGetCount(restored) == 3 &&
        MappingHasDestination(restored, voice, right_option) &&
        MappingHasDestination(restored, menu, space) &&
        MappingHasDestination(restored, television, space);
    CFRelease(current);
    if (originals != NULL) CFRelease(originals);
    if (replacements != NULL) CFRelease(replacements);
    if (desired != NULL) CFRelease(desired);
    if (restored != NULL) CFRelease(restored);
    if (!valid) {
        fputs("modifier mappings were not replaced and restored correctly\n", stderr);
        return 1;
    }
    return 0;
}

static int CheckHardwareMappedFnPassThrough(void) {
    const uint64_t voice = 0x000000070000003e;
    ReportFixture fixture = {.usages = &voice, .count = 1, .valid = true};
    const AxonkeyCallbacks callbacks = {.context = &fixture, .decode_report = DecodeReportFixture};
    const AxonkeyHardwareModifierMapping requested[] = {
        {
            .source = 0x000000070000003E,
            .destination = 0x000000FF00000003,
        },
    };
    AxonkeyInputState state = NewReportState(&callbacks);
    state.modifier_mappings = requested;
    state.modifier_mapping_count = 1;
    const uint8_t pressed_report[] = {0x3e, 0x00};
    axonkey_arm_report_events(&state, 1, pressed_report, sizeof(pressed_report));

    CGEventRef function_event = CGEventCreateKeyboardEvent(NULL, 63, true);
    CGEventSetFlags(function_event, kCGEventFlagMaskSecondaryFn);
    CGEventRef filtered_function = axonkey_event_tap_callback(
        NULL,
        kCGEventFlagsChanged,
        function_event,
        &state
    );
    CFRelease(function_event);
    if (filtered_function == NULL) {
        fputs("hardware-mapped Fn event was filtered\n", stderr);
        return 1;
    }

    CGEventRef original_event = CGEventCreateKeyboardEvent(NULL, 96, true);
    CGEventRef filtered_original = axonkey_event_tap_callback(
        NULL,
        kCGEventKeyDown,
        original_event,
        &state
    );
    CFRelease(original_event);
    if (filtered_original != NULL) {
        fputs("original event for hardware-mapped Fn source was not filtered\n", stderr);
        return 1;
    }
    return 0;
}

static int CheckTelevisionPassThroughFiltered(void) {
    const uint64_t television = 0x0000000700000035;
    ReportFixture fixture = {.usages = &television, .count = 1, .valid = true};
    const AxonkeyCallbacks callbacks = {.context = &fixture, .decode_report = DecodeReportFixture};
    AxonkeyInputState state = NewReportState(&callbacks);
    const uint8_t pressed_report[] = {0x35, 0x00};
    axonkey_arm_report_events(&state, 1, pressed_report, sizeof(pressed_report));

    CGEventRef down_event = CGEventCreateKeyboardEvent(NULL, 50, true);
    CGEventRef filtered_down = axonkey_event_tap_callback(
        NULL,
        kCGEventKeyDown,
        down_event,
        &state
    );
    CFRelease(down_event);
    if (filtered_down != NULL) {
        fputs("television key-down pass-through was not filtered\n", stderr);
        return 1;
    }

    const uint8_t released_report[] = {0x00, 0x00};
    fixture.count = 0;
    axonkey_arm_report_events(&state, 1, released_report, sizeof(released_report));
    CGEventRef up_event = CGEventCreateKeyboardEvent(NULL, 50, false);
    CGEventRef filtered_up = axonkey_event_tap_callback(
        NULL,
        kCGEventKeyUp,
        up_event,
        &state
    );
    CFRelease(up_event);
    if (filtered_up != NULL) {
        fputs("television key-up pass-through was not filtered\n", stderr);
        return 1;
    }
    return 0;
}

static int CheckPowerGuardFiltered(void) {
    const uint64_t power = 0x0000000700000066;
    ReportFixture fixture = {.usages = &power, .count = 1, .valid = true};
    const AxonkeyCallbacks callbacks = {.context = &fixture, .decode_report = DecodeReportFixture};
    AxonkeyInputState state = NewReportState(&callbacks);
    const uint8_t down_report[] = {0x66, 0x00};
    const uint8_t up_report[] = {0x00, 0x00};
    axonkey_arm_report_events(&state, 1, down_report, sizeof(down_report));
    CGEventRef escape = CGEventCreateKeyboardEvent(NULL, 53, true);
    bool escape_filtered = axonkey_event_tap_callback(NULL, kCGEventKeyDown, escape, &state) == NULL;
    CFRelease(escape);
    if (!escape_filtered) { fputs("pre-existing Power to Escape mapping leaked\n", stderr); return 1; }
    // Only this remote's remapped F20 is swallowed, including held repeats.
    for (int repeat = 0; repeat < 2; repeat++) {
        CGEventRef event = CGEventCreateKeyboardEvent(NULL, 90, true);
        CGEventSetIntegerValueField(event, kCGKeyboardEventAutorepeat, repeat);
        bool filtered = axonkey_event_tap_callback(NULL, kCGEventKeyDown, event, &state) == NULL;
        CFRelease(event);
        if (!filtered) { fputs("guard F20 key-down leaked\n", stderr); return 1; }
    }
    // Axonkey's configured output must still reach applications, even F20.
    axonkey_macos_post_key(90, true, 0, false, false);
    if (axonkey_event_tap_callback(NULL, kCGEventKeyDown, captured_posted_event, &state) == NULL) {
        fputs("configured synthetic output was swallowed\n", stderr); return 1;
    }
    fixture.count = 0;
    axonkey_arm_report_events(&state, 1, up_report, sizeof(up_report));
    CGEventRef event = CGEventCreateKeyboardEvent(NULL, 90, false);
    bool filtered = axonkey_event_tap_callback(NULL, kCGEventKeyUp, event, &state) == NULL;
    CFRelease(event);
    if (!filtered) { fputs("guard F20 key-up leaked\n", stderr); return 1; }
    event = CGEventCreateKeyboardEvent(NULL, 90, true);
    bool passed = axonkey_event_tap_callback(NULL, kCGEventKeyDown, event, &state) == event;
    CFRelease(event);
    if (!passed) { fputs("unrelated F20 key was swallowed\n", stderr); return 1; }
    return 0;
}

static int CheckDescriptorReportBoundary(void) {
    const uint64_t voice = 0x000000070000003e;
    ReportFixture fixture = {.usages = &voice, .count = 1, .valid = true};
    const AxonkeyCallbacks callbacks = {.context = &fixture, .decode_report = DecodeReportFixture};
    AxonkeyInputState state = NewReportState(&callbacks);
    const uint8_t opaque_report[] = {0xab};
    state.event_tap = NULL;
    axonkey_arm_report_events(&state, 42, opaque_report, sizeof(opaque_report));
    if (fixture.calls != 1 || state.pending_event_count != 0) {
        fputs("seized input did not call the descriptor decoder\n", stderr); return 1;
    }
    state.event_tap = (CFMachPortRef)1;
    axonkey_arm_report_events(&state, 42, opaque_report, sizeof(opaque_report));
    size_t armed = state.pending_event_count;
    if (state.active_usage_count != 1 || state.active_usages[0] != voice || armed != 2) {
        fputs("descriptor source did not arm its native and Fn events\n", stderr); return 1;
    }
    axonkey_arm_report_events(&state, 42, opaque_report, sizeof(opaque_report));
    fixture.valid = false;
    axonkey_arm_report_events(&state, 42, opaque_report, sizeof(opaque_report));
    if (state.pending_event_count != armed || state.active_usage_count != 1) {
        fputs("repeated or invalid descriptor report changed held state\n", stderr); return 1;
    }
    fixture.valid = true;
    fixture.count = 0;
    axonkey_arm_report_events(&state, 42, opaque_report, sizeof(opaque_report));
    if (state.active_usage_count != 0 || state.held_event_count != 0 ||
        state.pending_event_count != 2 || state.pending_events[0].down || state.pending_events[1].down) {
        fputs("descriptor release did not clear native and Fn held events\n", stderr); return 1;
    }
    const uint64_t consumer = 0x0000000c00000035;
    const AxonkeyNativeSource consumer_source = {consumer, AXONKEY_NATIVE_EVENT_KEYBOARD, 115, 0};
    state = NewReportState(&callbacks);
    state.sources = &consumer_source;
    state.source_count = 1;
    fixture.usages = &consumer;
    fixture.count = 1;
    axonkey_arm_report_events(&state, 42, opaque_report, sizeof(opaque_report));
    if (state.active_usages[0] != consumer || state.pending_event_count != 1 ||
        state.pending_events[0].code != 115) {
        fputs("native source lookup lost the HID usage page\n", stderr); return 1;
    }
    return 0;
}

static int CheckPointerEvents(void) {
    const int axes[][2] = {{1, 0}, {-1, 0}, {0, 1}, {0, -1}};
    for (int i = 0; i < 4; i++) {
        int before = posted_event_count;
        if (!axonkey_macos_post_wheel(axes[i][0], axes[i][1]) ||
            posted_event_count != before + 1 ||
            captured_posted_tap != kCGHIDEventTap ||
            CGEventGetType(captured_posted_event) != kCGEventScrollWheel ||
            CGEventGetIntegerValueField(captured_posted_event, kCGScrollWheelEventDeltaAxis1) != axes[i][0] ||
            CGEventGetIntegerValueField(captured_posted_event, kCGScrollWheelEventDeltaAxis2) != axes[i][1] ||
            CGEventGetIntegerValueField(captured_posted_event, kCGScrollWheelEventIsContinuous) != 0 ||
            CGEventGetIntegerValueField(captured_posted_event, kCGEventSourceUserData) != AXONKEY_SYNTHETIC_EVENT_MARKER) {
            fputs("incorrect wheel event\n", stderr);
            return 1;
        }
    }
    const int buttons[] = {0, 1, 2, 3, 4};
    const CGEventType downs[] = {kCGEventLeftMouseDown, kCGEventRightMouseDown, kCGEventOtherMouseDown, kCGEventOtherMouseDown, kCGEventOtherMouseDown};
    const CGEventType ups[] = {kCGEventLeftMouseUp, kCGEventRightMouseUp, kCGEventOtherMouseUp, kCGEventOtherMouseUp, kCGEventOtherMouseUp};
    for (int i = 0; i < 5; i++) {
        int button = buttons[i];
        int before = posted_event_count;
        if (!axonkey_macos_post_mouse_click(button) || posted_event_count != before + 2 ||
            CGEventGetType(previous_posted_event) != downs[i] ||
            CGEventGetType(captured_posted_event) != ups[i] ||
            !CGPointEqualToPoint(CGEventGetLocation(previous_posted_event), CGEventGetLocation(captured_posted_event))) {
            fputs("incorrect mouse down/up pair\n", stderr);
            return 1;
        }
        CGEventRef events[] = {previous_posted_event, captured_posted_event};
        for (int field = 0; field < 2; field++) {
            if (CGEventGetIntegerValueField(events[field], kCGMouseEventButtonNumber) != button ||
                CGEventGetIntegerValueField(events[field], kCGMouseEventClickState) != 1 ||
                CGEventGetIntegerValueField(events[field], kCGEventSourceUserData) != AXONKEY_SYNTHETIC_EVENT_MARKER) {
                fputs("incorrect mouse event fields\n", stderr);
                return 1;
            }
        }
    }
    int before = posted_event_count;
    if (axonkey_macos_post_mouse_click(5) || posted_event_count != before) return 1;
    const int moves[][2] = {{0, -20}, {0, 20}, {-20, 0}, {20, 0}};
    for (int i = 0; i < 4; i++) {
        CGEventRef probe = CGEventCreate(NULL);
        CGPoint origin = probe == NULL ? CGPointZero : CGEventGetLocation(probe);
        if (probe != NULL) CFRelease(probe);
        before = posted_event_count;
        if (!axonkey_macos_post_mouse_move(moves[i][0], moves[i][1]) ||
            posted_event_count != before + 1 ||
            captured_posted_tap != kCGHIDEventTap ||
            CGEventGetType(captured_posted_event) != kCGEventMouseMoved ||
            CGEventGetIntegerValueField(captured_posted_event, kCGEventSourceUserData) != AXONKEY_SYNTHETIC_EVENT_MARKER) {
            fputs("incorrect mouse move event\n", stderr);
            return 1;
        }
        CGPoint moved = CGEventGetLocation(captured_posted_event);
        if (moved.x != origin.x + moves[i][0] || moved.y != origin.y + moves[i][1]) {
            fprintf(stderr, "mouse move location actual=(%f,%f) expected=(%f,%f)\n",
                    moved.x, moved.y, origin.x + moves[i][0], origin.y + moves[i][1]);
            return 1;
        }
    }
    return 0;
}

static int CheckMouseScrollAmounts(void) {
    CGEventRef event = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitLine, 2, 0, 0);
    CGEventField lines[] = {kCGScrollWheelEventDeltaAxis1, kCGScrollWheelEventDeltaAxis2};
    CGEventField fixed[] = {kCGScrollWheelEventFixedPtDeltaAxis1, kCGScrollWheelEventFixedPtDeltaAxis2};
    CGEventField points[] = {kCGScrollWheelEventPointDeltaAxis1, kCGScrollWheelEventPointDeltaAxis2};
    for (int axis = 0; axis < 2; axis++) {
        for (int sign = -1; sign <= 1; sign += 2) {
            CGEventSetIntegerValueField(event, kCGScrollWheelEventIsContinuous, 0);
            CGEventSetIntegerValueField(event, lines[axis], sign);
            CGEventSetDoubleValueField(event, fixed[axis], sign * 0.25);
            if (axonkey_mouse_scroll_amount(event, lines[axis], fixed[axis], points[axis]) != sign) {
                fprintf(stderr, "First discrete tick must trigger despite fractional line delta\n");
                CFRelease(event);
                return 1;
            }
            CGEventSetIntegerValueField(event, lines[axis], 0);
            CGEventSetDoubleValueField(event, fixed[axis], sign * 0.25);
            if (axonkey_mouse_scroll_amount(event, lines[axis], fixed[axis], points[axis]) != sign * 0.25) {
                fprintf(stderr, "fraction actual=%f fixed=%f line=%lld\n", axonkey_mouse_scroll_amount(event, lines[axis], fixed[axis], points[axis]), CGEventGetDoubleValueField(event, fixed[axis]), (long long)CGEventGetIntegerValueField(event, lines[axis]));
                CFRelease(event);
                return 1;
            }
            CGEventSetIntegerValueField(event, kCGScrollWheelEventIsContinuous, 1);
            CGEventSetIntegerValueField(event, points[axis], sign * 2);
            if (axonkey_mouse_scroll_amount(event, lines[axis], fixed[axis], points[axis]) != sign * 0.2) {
                fprintf(stderr, "Continuous scroll must retain fractional accumulation\n");
                CFRelease(event);
                return 1;
            }
        }
    }
    CFRelease(event);
    return 0;
}

typedef struct {
    int calls;
    double x, y, vertical;
} MouseScrollFixture;

static bool CaptureMouseScroll(void *context, double x, double y, double left, double top,
    double right, double bottom, double vertical, double horizontal) {
    (void)left; (void)top; (void)right; (void)bottom; (void)horizontal;
    MouseScrollFixture *fixture = context;
    fixture->calls++;
    fixture->x = x;
    fixture->y = y;
    fixture->vertical = vertical;
    return false;
}

static bool MouseInactive(void *context) {
    (void)context;
    return false;
}

// The session tap does not receive pointer moves, so a wheel event on its own
// must still hand the edge logic that event's location and delta.
static int CheckMouseScrollWithoutMove(void) {
    CGEventMask expectedMask = CGEventMaskBit(kCGEventScrollWheel)
        | CGEventMaskBit(kCGEventLeftMouseDown) | CGEventMaskBit(kCGEventLeftMouseUp)
        | CGEventMaskBit(kCGEventRightMouseDown) | CGEventMaskBit(kCGEventRightMouseUp)
        | CGEventMaskBit(kCGEventOtherMouseDown) | CGEventMaskBit(kCGEventOtherMouseUp);
    CGEventMask actualMask = AxonkeyMouseEventMask();
    if ((actualMask & CGEventMaskBit(kCGEventMouseMoved)) != 0 || actualMask != expectedMask) {
        fprintf(stderr, "unexpected mouse tap mask: actual=0x%llx expected=0x%llx\n",
            (unsigned long long)actualMask, (unsigned long long)expectedMask);
        return 1;
    }
    MouseScrollFixture fixture = {0};
    AxonkeyMouseCapture capture = {.context = &fixture, .on_scroll = CaptureMouseScroll};
    CGEventRef event = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitLine, 1, 2);
    CGEventSetLocation(event, CGPointMake(42.0, 7.0));
    axonkey_mouse_callback(NULL, kCGEventScrollWheel, event, &capture);
    if (fixture.calls != 1 || fixture.vertical != 2.0 || fixture.x != 42.0 || fixture.y != 7.0) {
        CFRelease(event);
        fprintf(stderr, "scroll without move: calls=%d vertical=%.1f at=(%.1f,%.1f)\n",
            fixture.calls, fixture.vertical, fixture.x, fixture.y);
        return 1;
    }
    capture.is_active = MouseInactive;
    if (axonkey_mouse_callback(NULL, kCGEventScrollWheel, event, &capture) != event || fixture.calls != 1) {
        CFRelease(event);
        fputs("inactive mouse capture still dispatched scroll callback\n", stderr);
        return 1;
    }
    CFRelease(event);
    return 0;
}

int main(void) {
    if (CheckMouseScrollAmounts()) return 1;
    if (CheckMouseScrollWithoutMove()) return 1;
    @autoreleasepool {
        Method method = class_getClassMethod([NSEvent class], @selector(eventWithCGEvent:));
        IMP original = method_setImplementation(method, (IMP)RejectEventWithCGEvent);
        int result = CheckPointerEvents() || CheckSystemEvent(NX_KEYTYPE_SOUND_UP, NX_KEYDOWN) ||
            CheckSystemEvent(NX_KEYTYPE_SOUND_DOWN, NX_KEYUP) ||
            CheckModifierEvent(
                59,
                kCGEventFlagMaskControl | NX_DEVICELCTLKEYMASK,
                true
            ) ||
            CheckControlRightArrowEvent(true) ||
            CheckControlRightArrowEvent(false) ||
            CheckPasteShortcutWithHeldSecondaryFn(false) ||
            CheckPasteShortcutWithHeldSecondaryFn(true) ||
            CheckModifierMappingReplacementAndRestore() ||
            CheckDescriptorReportBoundary() ||
            CheckHardwareMappedFnPassThrough() ||
            CheckTelevisionPassThroughFiltered() ||
            CheckPowerGuardFiltered() ||
            CheckModifierEvent(
                59,
                kCGEventFlagMaskControl | NX_DEVICELCTLKEYMASK,
                false
            ) ||
            CheckModifierEvent(62, kCGEventFlagMaskControl | 0x00002000, true) ||
            CheckModifierEvent(62, kCGEventFlagMaskControl | 0x00002000, false) ||
            CheckModifierEvent(63, kCGEventFlagMaskSecondaryFn, true) ||
            CheckModifierEvent(63, kCGEventFlagMaskSecondaryFn, false);
        method_setImplementation(method, original);
        if (captured_posted_event != NULL) {
            CFRelease(captured_posted_event);
        }
        if (previous_posted_event != NULL) CFRelease(previous_posted_event);
        return result;
    }
}
