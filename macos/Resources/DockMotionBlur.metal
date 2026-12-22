#include <metal_stdlib>
using namespace metal;

struct FlightFrames {
    float4 current;
    float4 previous;
};

vertex float4 dockVertex(uint id [[vertex_id]]) {
    const float2 vertices[] = {float2(-1, -1), float2(3, -1), float2(-1, 3)};
    return float4(vertices[id], 0, 1);
}

fragment float4 dockShutter(
    float4 position [[position]],
    texture2d<float> image [[texture(0)]],
    constant FlightFrames &frames [[buffer(0)]]
) {
    constexpr sampler shutter(coord::normalized, address::clamp_to_zero, filter::linear);
    float4 center = image.sample(shutter, (position.xy - frames.current.xy) / frames.current.zw);
    float4 color = center;
    float sum = 1.0;
    // Integrate both translation and scale over the last display interval, including the center tap.
    for (int tap = 1; tap < 21; ++tap) {
        float t = float(tap) / 20.0;
        float4 rect = mix(frames.current, frames.previous, t);
        float weight = (1.0 - t) * (1.0 - t);
        color += weight * image.sample(shutter, (position.xy - rect.xy) / rect.zw);
        sum += weight;
    }
    return mix(color / sum, center, 0.125);
}
