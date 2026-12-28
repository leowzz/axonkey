#import "../src-tauri/native/macos_overlay.m"
#include <assert.h>
#include <stdio.h>

static void runFor(NSTimeInterval duration) {
    [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:duration]];
}

static unsigned int currentOverlayStatus(void) {
    return (profileSwitchPanel.visible ? 1u : 0u) | (profileSwitchPanel.onActiveSpace ? 2u : 0u);
}

static unsigned int waitForActiveSpaceStatus(unsigned int status, NSTimeInterval timeout) {
    NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:timeout];
    while (status != 3 && [deadline timeIntervalSinceNow] > 0) {
        runFor(0.02);
        status = currentOverlayStatus();
    }
    if (status != 3) {
        fprintf(
            stderr,
            "expected status=3 (visible+onActiveSpace), got status=%u (visible=%d onActiveSpace=%d)\n",
            status,
            (int)profileSwitchPanel.visible,
            (int)profileSwitchPanel.onActiveSpace
        );
    }
    return status;
}

int main(void) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        // Exercise the same regular-app policy as an open Axonkey main window.
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        BOOL wasActive = NSApp.active;
        unsigned int status = waitForActiveSpaceStatus(
            axonkey_show_profile_switch_overlay("客厅遥控器", "工作", "游戏"),
            0.25
        );
        assert(status == 3); // visible, on the currently active Space
        assert(NSApp.active == wasActive);
        assert([profileSwitchPanel isKindOfClass:NSPanel.class]);
        assert(profileSwitchPanel.styleMask & NSWindowStyleMaskNonactivatingPanel);
        assert(profileSwitchPanel.collectionBehavior & NSWindowCollectionBehaviorMoveToActiveSpace);
        assert(!(profileSwitchPanel.collectionBehavior & NSWindowCollectionBehaviorCanJoinAllSpaces));
        assert(profileSwitchPanel.collectionBehavior & NSWindowCollectionBehaviorFullScreenAuxiliary);
        assert(profileSwitchPanel.collectionBehavior & NSWindowCollectionBehaviorCanJoinAllApplications);
        assert(!profileSwitchPanel.canBecomeKeyWindow);
        assert(!profileSwitchPanel.canBecomeMainWindow);
        assert(!profileSwitchPanel.keyWindow);
        assert(profileSwitchPanel.ignoresMouseEvents);
        assert(profileSwitchPanel.level == NSStatusWindowLevel);
        assert([profileSwitchPanel.deviceLabel.stringValue isEqualToString:@"客厅遥控器 · 配置已切换"]);
        assert([profileSwitchPanel.fromLabel.stringValue isEqualToString:@"工作"]);
        assert([profileSwitchPanel.toLabel.stringValue isEqualToString:@"游戏"]);
        NSVisualEffectView *blur = (NSVisualEffectView *)profileSwitchPanel.contentView.subviews.firstObject;
        assert([blur isKindOfClass:NSVisualEffectView.class]);
        assert(blur.blendingMode == NSVisualEffectBlendingModeBehindWindow);
        assert(blur.state == NSVisualEffectStateActive);
        NSRect area = profileSwitchPanel.screen.visibleFrame;
        assert(NSContainsRect(area, profileSwitchPanel.frame));
        assert(NSMidY(profileSwitchPanel.frame) < NSMidY(area));

        AxonkeyProfileSwitchPanel *firstPanel = profileSwitchPanel;
        runFor(1.1);
        status = waitForActiveSpaceStatus(
            axonkey_show_profile_switch_overlay("客厅遥控器", "游戏", "阅读"),
            0.25
        );
        assert(status == 3);
        assert(profileSwitchPanel == firstPanel);
        runFor(1.1); // The original notification's expiry must not hide this one.
        assert(profileSwitchPanel.visible);
        assert([profileSwitchPanel.toLabel.stringValue isEqualToString:@"阅读"]);
        assert(NSApp.active == wasActive);
        runFor(1.2);
        assert(!profileSwitchPanel.visible);
        // Reuse after hiding must also join the active Space.
        status = waitForActiveSpaceStatus(
            axonkey_show_profile_switch_overlay("客厅遥控器", "阅读", "工作"),
            0.25
        );
        assert(status == 3);
        assert(NSApp.active == wasActive);
        [profileSwitchPanel orderOut:nil];
        puts("native panel: active_space=1 nonactivating=1 lower_half=1 blur=1 rapid_switch_expiry=1 reuse=1");
    }
    return 0;
}
