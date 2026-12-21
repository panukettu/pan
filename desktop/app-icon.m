#import <AppKit/AppKit.h>

void pan_set_app_icon(const char *path) {
    NSString *file = path[0] ? [NSString stringWithUTF8String:path] : nil;
    dispatch_async(dispatch_get_main_queue(), ^{
        NSApp.applicationIconImage = file ? [[NSImage alloc] initWithContentsOfFile:file] : nil;
    });
}
