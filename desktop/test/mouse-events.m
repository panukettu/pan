#import <AppKit/AppKit.h>

@interface MouseTestWindow : NSWindow
@property int received;
@end

@implementation MouseTestWindow
- (void)sendEvent:(NSEvent *)event {
    if (event.type == NSEventTypeOtherMouseDown) self.received |= 1 << event.buttonNumber;
}
@end

int send_mouse_events(void) {
    __block int received;
    dispatch_sync(dispatch_get_main_queue(), ^{
        MouseTestWindow *window = [[MouseTestWindow alloc] initWithContentRect:NSMakeRect(0, 0, 100, 100)
            styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
        NSEvent *event = [NSEvent mouseEventWithType:NSEventTypeOtherMouseDown location:NSMakePoint(10, 10)
            modifierFlags:0 timestamp:0 windowNumber:window.windowNumber context:nil
            eventNumber:0 clickCount:1 pressure:1];
        CGEventRef mouse = CGEventCreateCopy(event.CGEvent);
        for (int button = 2; button <= 4; button++) {
            CGEventSetIntegerValueField(mouse, kCGMouseEventButtonNumber, button);
            [NSApp sendEvent:[NSEvent eventWithCGEvent:mouse]];
        }
        CFRelease(mouse);
        received = window.received;
    });
    return received;
}
