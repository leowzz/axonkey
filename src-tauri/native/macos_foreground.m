#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <math.h>

static NSString *AKNonEmptyString(id value) {
    if ([value isKindOfClass:NSString.class]) {
        NSString *string = (NSString *)value;
        return string.length > 0 ? string : nil;
    }
    return nil;
}

int axonkey_foreground_application(const char *path, char *output, size_t capacity) {
    if (!output || capacity == 0) return -1;
    @autoreleasepool {
        @try {
            NSRunningApplication *running = path ? nil : NSWorkspace.sharedWorkspace.frontmostApplication;
            if (!path && !running) return 0;
            NSURL *url = nil;
            if (path) {
                if (path[0] == '\0') return -1;
                NSString *pathString = [NSString stringWithUTF8String:path];
                if (!pathString || pathString.length == 0) return -1;
                url = [NSURL fileURLWithPath:pathString];
            } else {
                url = running.bundleURL;
            }
            if (!url || !url.path.length || ![url.pathExtension.lowercaseString isEqualToString:@"app"]) {
                return path ? -1 : 0;
            }
            NSBundle *bundle = path ? [NSBundle bundleWithURL:url] : nil;
            if (path && (!bundle || ![NSFileManager.defaultManager fileExistsAtPath:url.path])) return -1;
            NSString *identifier = AKNonEmptyString(running.bundleIdentifier) ?: AKNonEmptyString(bundle.bundleIdentifier);
            NSString *name = AKNonEmptyString(running.localizedName)
                ?: AKNonEmptyString([bundle objectForInfoDictionaryKey:@"CFBundleDisplayName"])
                ?: AKNonEmptyString([bundle objectForInfoDictionaryKey:@"CFBundleName"])
                ?: AKNonEmptyString(url.lastPathComponent.stringByDeletingPathExtension)
                ?: @"";
            NSString *identity = identifier.length ? identifier : url.path;
            NSDictionary *app = @{
                @"id": [@"macos:" stringByAppendingString:identity],
                @"name": name,
                @"path": url.path,
            };
            NSData *json = [NSJSONSerialization dataWithJSONObject:app options:0 error:nil];
            if (!json || !json.bytes || json.length >= capacity) return -1;
            memcpy(output, json.bytes, json.length);
            output[json.length] = 0;
            return 1;
        } @catch (NSException *exception) {
            (void)exception;
            return -1;
        }
    }
}

int axonkey_application_icon(const char *app_id, const char *path, char *output, size_t capacity) {
    if (!output || capacity == 0) return -1;
    @autoreleasepool {
        @try {
            NSString *resolvedPath = nil;
            if (path && path[0]) {
                NSString *candidate = [NSString stringWithUTF8String:path];
                if (candidate.length && [NSFileManager.defaultManager fileExistsAtPath:candidate]) {
                    resolvedPath = candidate;
                }
            }
            if (!resolvedPath && app_id && strncmp(app_id, "macos:", 6) == 0) {
                NSString *identity = [NSString stringWithUTF8String:app_id + 6];
                if (identity.length) {
                    if ([identity hasPrefix:@"/"]) {
                        if ([NSFileManager.defaultManager fileExistsAtPath:identity]) {
                            resolvedPath = identity;
                        }
                    } else {
                        NSURL *url = [NSWorkspace.sharedWorkspace URLForApplicationWithBundleIdentifier:identity];
                        if (url.path.length && [NSFileManager.defaultManager fileExistsAtPath:url.path]) {
                            resolvedPath = url.path;
                        }
                    }
                }
            }
            if (!resolvedPath) return 0;
            NSImage *icon = [NSWorkspace.sharedWorkspace iconForFile:resolvedPath];
            if (!icon) return 0;
            NSBitmapImageRep *rep = [[NSBitmapImageRep alloc]
                initWithBitmapDataPlanes:NULL
                              pixelsWide:32
                              pixelsHigh:32
                           bitsPerSample:8
                         samplesPerPixel:4
                                hasAlpha:YES
                                isPlanar:NO
                          colorSpaceName:NSDeviceRGBColorSpace
                             bytesPerRow:0
                            bitsPerPixel:0];
            if (!rep || !rep.bitmapData) return 0;
            memset(rep.bitmapData, 0, (size_t)rep.bytesPerRow * 32);
            rep.size = NSMakeSize(32, 32);
            [NSGraphicsContext saveGraphicsState];
            @try {
                NSGraphicsContext *context = [NSGraphicsContext graphicsContextWithBitmapImageRep:rep];
                if (!context) {
                    return 0;
                }
                [NSGraphicsContext setCurrentContext:context];
                context.imageInterpolation = NSImageInterpolationHigh;
                [icon drawInRect:NSMakeRect(0, 0, 32, 32)
                        fromRect:NSZeroRect
                       operation:NSCompositingOperationSourceOver
                        fraction:1.0];
            } @finally {
                [NSGraphicsContext restoreGraphicsState];
            }
            NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
            if (!png.length) return 0;
            NSString *dataUrl = [@"data:image/png;base64," stringByAppendingString:[png base64EncodedStringWithOptions:0]];
            NSData *utf8 = [dataUrl dataUsingEncoding:NSUTF8StringEncoding];
            if (!utf8 || !utf8.bytes || utf8.length >= capacity) return -1;
            memcpy(output, utf8.bytes, utf8.length);
            output[utf8.length] = 0;
            return 1;
        } @catch (NSException *exception) {
            (void)exception;
            return -1;
        }
    }
}

int axonkey_desktop_activity(int *out_screen_locked, double *out_idle_secs) {
    if (!out_screen_locked || !out_idle_secs) return -1;
    *out_screen_locked = -1;
    *out_idle_secs = -1.0;
    @autoreleasepool {
        @try {
            CFDictionaryRef session = CGSessionCopyCurrentDictionary();
            if (session != NULL) {
                NSDictionary *dict = (__bridge NSDictionary *)session;
                id lockedVal = dict[@"CGSSessionScreenIsLocked"];
                if ([lockedVal respondsToSelector:@selector(boolValue)]) {
                    *out_screen_locked = [lockedVal boolValue] ? 1 : 0;
                } else {
                    *out_screen_locked = 0;
                }
                CFRelease(session);
            }
            CFTimeInterval idle = CGEventSourceSecondsSinceLastEventType(
                kCGEventSourceStateCombinedSessionState,
                kCGAnyInputEventType
            );
            if (isfinite(idle) && idle >= 0.0) {
                *out_idle_secs = (double)idle;
            }
            return 0;
        } @catch (NSException *exception) {
            (void)exception;
            return -1;
        }
    }
}
