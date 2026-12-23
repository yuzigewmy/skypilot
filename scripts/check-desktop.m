#import <AppKit/AppKit.h>
#include <node_api.h>

// Register the temporary host with AppKit without opening a window or activating it.
NAPI_MODULE_INIT() {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        if (app.activationPolicy != NSApplicationActivationPolicyRegular || app.isActive)
            napi_throw_error(env, NULL, "Expected a backgrounded regular test app");
    }
    return exports;
}
