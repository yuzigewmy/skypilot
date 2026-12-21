#include <metal_stdlib>
using namespace metal;

struct BlossomOrbUniforms {
    float time;
    float speechLevel;
    float workingAmount;
    float2 resolution;
};

struct OrbVertexOut {
    float4 position [[position]];
    float2 uv;
};

vertex OrbVertexOut blossomOrbVertex(uint vertexID [[vertex_id]]) {
    // Fullscreen clip-space triangle covering [-1, 1]^2 without a vertex buffer.
    float2 positions[3] = {
        float2(-1.0, -1.0),
        float2( 3.0, -1.0),
        float2(-1.0,  3.0)
    };
    float2 pos = positions[min(vertexID, 2u)];

    OrbVertexOut out;
    out.position = float4(pos, 0.0, 1.0);
    out.uv = pos * 0.5 + 0.5;
    return out;
}

fragment float4 blossomOrbFragment(
    OrbVertexOut in [[stage_in]],
    constant BlossomOrbUniforms &u [[buffer(0)]]
) {
    float2 res = max(u.resolution, float2(1.0, 1.0));
    float minDim = min(res.x, res.y);
    float2 p = ((in.uv * res) - 0.5 * res) / (0.5 * minDim);

    float speech = clamp(u.speechLevel, 0.0, 1.0);
    float working = clamp(u.workingAmount, 0.0, 1.0);
    float t = u.time;

    float r = length(p);
    float theta = atan2(p.y, p.x);

    // Breathing base radius + 6-petal counter-rotating harmonic blossom modulation.
    float spinRate = mix(0.65, 1.85, working);
    float breath = 0.028 * sin(t * 2.1) + 0.085 * speech;
    float petalPrimary = cos(6.0 * theta - t * spinRate * 1.4);
    float petalSecondary = sin(6.0 * theta + t * spinRate * 0.9 + 1.1);
    float petalEnvelope = (0.045 + 0.115 * speech + 0.035 * working) * petalPrimary
                        + (0.022 + 0.055 * speech) * petalSecondary;

    float orbRadius = clamp(0.68 + breath + petalEnvelope, 0.35, 0.94);

    // Soft anti-aliased glass shell boundary and volumetric outer aura.
    float edgeSoftness = max(2.2 / minDim, 0.022);
    float bodyMask = 1.0 - smoothstep(orbRadius - edgeSoftness, orbRadius + edgeSoftness, r);
    float haloMask = exp(-max(0.0, r - orbRadius * 0.72) * (4.4 - 1.3 * speech)) * (0.28 + 0.42 * speech);

    // Normalized interior spherical coordinate for glass Fresnel + plasma swirl.
    float normR = clamp(r / max(orbRadius, 0.001), 0.0, 1.0);
    float z = sqrt(max(0.0, 1.0 - normR * normR));
    float fresnel = pow(1.0 - z, 2.4);

    // Internal plasma caustics driven by 6-fold angular interference.
    float swirlAngle = theta + (1.0 - normR) * (1.4 + 1.2 * working) - t * spinRate;
    float plasmaWave = 0.5 + 0.5 * sin(6.0 * swirlAngle + normR * 5.2 - t * 2.4);
    float corePulse = exp(-normR * normR * (3.2 - 1.2 * speech));

    float3 deepSapphire = float3(0.05, 0.22, 0.62);
    float3 electricCyan = float3(0.16, 0.78, 1.00);
    float3 blossomViolet = float3(0.58, 0.32, 0.98);
    float3 activeCoral = float3(0.98, 0.46, 0.82);

    float3 basePalette = mix(deepSapphire, electricCyan, plasmaWave);
    basePalette = mix(basePalette, blossomViolet, 0.42 * (0.5 + 0.5 * petalPrimary));
    basePalette = mix(basePalette, activeCoral, clamp(0.28 * working + 0.45 * speech * plasmaWave, 0.0, 0.85));

    // Specular top-left glass highlight + crisp Fresnel rim.
    float2 lightDir = normalize(float2(-0.48, 0.62));
    float specDot = max(0.0, dot(p / max(orbRadius, 0.001), lightDir) * 0.65 + z * 0.55);
    float specular = pow(specDot, 10.0) * 0.55;

    float3 interiorColor = basePalette * (0.62 + 0.55 * corePulse)
                         + float3(0.75, 0.92, 1.0) * (fresnel * (0.65 + 0.35 * speech) + specular)
                         + float3(0.95, 0.98, 1.0) * (corePulse * (0.20 + 0.45 * speech));

    float3 haloColor = mix(electricCyan, blossomViolet, 0.5 + 0.5 * sin(theta * 3.0 - t));

    float alpha = clamp(bodyMask * (0.86 + 0.14 * fresnel) + haloMask * (1.0 - bodyMask), 0.0, 1.0);
    float3 finalRGB = interiorColor * bodyMask + haloColor * (haloMask * (1.0 - bodyMask));

    // Output premultiplied alpha for clean transparent CAMetalLayer compositing.
    return float4(finalRGB * alpha, alpha);
}
