#import <AppKit/AppKit.h>

static id monitor;

void pan_install_mouse_nav(void (*cb)(int32_t button)) {
    dispatch_block_t install = ^{
        monitor = [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskOtherMouseDown
            handler:^NSEvent *(NSEvent *event) {
                NSInteger button = event.buttonNumber;
                if (event.window && (button == 3 || button == 4)) {
                    cb((int32_t)button);
                    return nil;
                }
                return event;
            }];
    };
    if (NSThread.isMainThread) install();
    else dispatch_async(dispatch_get_main_queue(), install);
}

void pan_remove_mouse_nav(void) {
    // The Bun worker can release its callback once the main queue has drained.
    dispatch_block_t remove = ^{
        if (!monitor) return;
        [NSEvent removeMonitor:monitor];
        monitor = nil;
    };
    if (NSThread.isMainThread) remove();
    else dispatch_sync(dispatch_get_main_queue(), remove);
}
