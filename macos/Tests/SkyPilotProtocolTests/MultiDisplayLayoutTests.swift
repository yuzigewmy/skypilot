import CoreGraphics
import Foundation
import Testing
@testable import SkyPilotProtocol

@Suite("Milestone 2 — MultiDisplayLayout Geometry, Clamping & Wire Parity Tests")
struct MultiDisplayLayoutTests {
    private let display1 = DisplayGeometry(
        id: 101,
        originX: 0,
        originY: 0,
        widthPoints: 1440,
        heightPoints: 900,
        scaleFactor: 2.0
    )

    private let display2 = DisplayGeometry(
        id: 202,
        originX: 1440,
        originY: -180,
        widthPoints: 1920,
        heightPoints: 1080,
        scaleFactor: 2.0
    )

    @Test("Single display layout has zero strip height, full 0..1000 large view, and exact CoordinateMapper identity")
    func singleDisplayExactIdentityWithCoordinateMapper() {
        let layout = MultiDisplayLayout(
            displays: [display1],
            activeDisplayID: display1.id,
            mouseDisplayID: display1.id
        )

        #expect(!layout.isMultiDisplay)
        #expect(layout.stripHeightPx == 0)
        #expect(layout.largeViewNormalizedRect == NormalizedRect(x1: 0, y1: 0, x2: 1000, y2: 1000))
        #expect(layout.largeViewMaxNormY == 1000)
        #expect(layout.compositeWidthPx == layout.largeViewWidthPx)
        #expect(layout.compositeHeightPx == layout.largeViewHeightPx)
        #expect(layout.thumbnails.isEmpty)

        let sampleNormalizedPoints = [
            NormalizedPoint(x: 0, y: 0),
            NormalizedPoint(x: 500, y: 500),
            NormalizedPoint(x: 1000, y: 1000),
            NormalizedPoint(x: 123, y: 789),
            NormalizedPoint(x: 842, y: 317)
        ]

        for norm in sampleNormalizedPoints {
            let hit = layout.classifyNormalizedPoint(norm)
            #expect(hit == .largeView(localNormalized: norm))

            let expectedScreen = CoordinateMapper.toScreenPoint(norm, in: display1)
            let actualScreen = layout.compositeNormalizedToActiveDisplayCGPoint(norm)
            #expect(actualScreen == expectedScreen)
        }

        let sampleScreenPoints = [
            CGPoint(x: 0, y: 0),
            CGPoint(x: 720, y: 450),
            CGPoint(x: 1439, y: 899),
            CGPoint(x: 315.4, y: 612.8)
        ]

        for pt in sampleScreenPoints {
            #expect(
                layout.activeDisplayCGPointToCompositeNormalized(pt)
                    == CoordinateMapper.toNormalizedPoint(pt, in: display1)
            )
        }
    }

    @Test("Multi-display sorts deterministically by (rounded originX, rounded originY, id), scales within 1280x1280 even px, and clamps 4+ ultrawide tiles within 0..1000")
    func multiDisplayOrderingScalingAndUltrawideHorizontalClamping() {
        let rightDisplay = DisplayGeometry(
            id: 30,
            originX: 3440.2,
            originY: 0,
            widthPoints: 3440,
            heightPoints: 1440,
            scaleFactor: 2.0
        )
        let leftUpperDisplay = DisplayGeometry(
            id: 40,
            originX: -3440.1,
            originY: -200.4,
            widthPoints: 3440,
            heightPoints: 1440,
            scaleFactor: 2.0
        )
        let centerTieHighID = DisplayGeometry(
            id: 99,
            originX: 0.4,
            originY: 0.1,
            widthPoints: 3440,
            heightPoints: 1440,
            scaleFactor: 2.0
        )
        let centerTieLowID = DisplayGeometry(
            id: 12,
            originX: -0.3,
            originY: -0.2,
            widthPoints: 3440,
            heightPoints: 1440,
            scaleFactor: 2.0
        )
        let farRightDisplay = DisplayGeometry(
            id: 50,
            originX: 6880,
            originY: 0,
            widthPoints: 3440,
            heightPoints: 1440,
            scaleFactor: 2.0
        )

        // 5 ultrawide (3440x1440) displays passed in scrambled order
        let layout = MultiDisplayLayout(
            displays: [rightDisplay, centerTieHighID, farRightDisplay, leftUpperDisplay, centerTieLowID],
            activeDisplayID: centerTieLowID.id,
            mouseDisplayID: leftUpperDisplay.id,
            isPeekingDisplay: true
        )

        #expect(layout.isMultiDisplay)
        #expect(layout.orderedDisplays.map(\.id) == [40, 12, 99, 30, 50])
        #expect(layout.stripHeightPx == 132)
        #expect(layout.largeViewWidthPx <= 1280)
        #expect(layout.largeViewHeightPx <= 1280)
        #expect(layout.largeViewWidthPx.isMultiple(of: 2))
        #expect(layout.largeViewHeightPx.isMultiple(of: 2))
        #expect(layout.compositeWidthPx == layout.largeViewWidthPx)
        #expect(layout.compositeHeightPx == layout.largeViewHeightPx + 132)

        #expect(layout.thumbnails.count == 5)
        for (idx, tile) in layout.thumbnails.enumerated() {
            #expect(tile.index == idx)
            #expect(tile.displayID == layout.orderedDisplays[idx].id)
            #expect(tile.normalizedRect.x1 >= 0)
            #expect(tile.normalizedRect.x1 < tile.normalizedRect.x2)
            #expect(tile.normalizedRect.x2 <= 1000)
            #expect(tile.normalizedRect.y1 > layout.largeViewMaxNormY)
            #expect(tile.normalizedRect.y1 < tile.normalizedRect.y2)
            #expect(tile.normalizedRect.y2 <= 1000)
            #expect(tile.pixelRect.minX >= 0)
            #expect(tile.pixelRect.maxX <= CGFloat(layout.compositeWidthPx) + 0.001)

            if idx > 0 {
                let prev = layout.thumbnails[idx - 1]
                #expect(prev.normalizedRect.x2 < tile.normalizedRect.x1)
            }
        }

        // Also test 4 ultrawide displays when active display is narrow portrait Retina (2160x3840 px -> 720x1280 largeView)
        let portraitActive = DisplayGeometry(
            id: 7,
            originX: 0,
            originY: 0,
            widthPoints: 1080,
            heightPoints: 1920,
            scaleFactor: 2.0
        )
        let portraitPlusUltrawides = MultiDisplayLayout(
            displays: [portraitActive, leftUpperDisplay, rightDisplay, farRightDisplay, centerTieHighID],
            activeDisplayID: portraitActive.id,
            mouseDisplayID: portraitActive.id
        )
        #expect(portraitPlusUltrawides.largeViewWidthPx == 720)
        #expect(portraitPlusUltrawides.largeViewHeightPx == 1280)
        #expect(portraitPlusUltrawides.compositeHeightPx == 1412)
        for (idx, tile) in portraitPlusUltrawides.thumbnails.enumerated() {
            #expect(tile.normalizedRect.x1 >= 0)
            #expect(tile.normalizedRect.x1 < tile.normalizedRect.x2)
            #expect(tile.normalizedRect.x2 <= 1000)
            if idx > 0 {
                #expect(portraitPlusUltrawides.thumbnails[idx - 1].normalizedRect.x2 < tile.normalizedRect.x1)
            }
        }
    }

    @Test("classifyNormalizedPoint and activeDisplayCGPointToCompositeNormalized align pixel-for-pixel with Large View sub-rect")
    func classifyAndProjectActiveDisplayCenterWithoutVerticalSkew() {
        let layout = MultiDisplayLayout(
            displays: [display1, display2],
            activeDisplayID: display1.id,
            mouseDisplayID: display1.id
        )

        // Display 1 is 1440x900 @ 2x -> Large View = 1280x800, Strip = 132 -> Composite = 1280x932.
        #expect(layout.largeViewWidthPx == 1280)
        #expect(layout.largeViewHeightPx == 800)
        #expect(layout.compositeHeightPx == 932)

        // Vertical center of Display 1 (720, 450) MUST map to pixel center y=400 of 932px composite (429), NOT 500!
        let centerScreenPoint = CGPoint(x: 720, y: 450)
        let projected = layout.activeDisplayCGPointToCompositeNormalized(centerScreenPoint)
        #expect(projected.x == 500)
        #expect(projected.y != 500)
        #expect(projected.y == 429)

        let renderedTipPixelY = ((Double(projected.y) / 1000.0) * Double(layout.compositeHeightPx)).rounded()
        #expect(Int(renderedTipPixelY) == layout.largeViewHeightPx / 2)

        // Classify projected point back into .largeView -> rescaled localNormalized y returns to 500!
        let classifiedCenter = layout.classifyNormalizedPoint(projected)
        #expect(classifiedCenter == .largeView(localNormalized: NormalizedPoint(x: 500, y: 500)))

        // Classify each thumbnail center -> returns .thumbnail(displayID: ..., index: ...)
        for tile in layout.thumbnails {
            let hit = layout.classifyNormalizedPoint(tile.normalizedCenter)
            #expect(hit == .thumbnail(displayID: tile.displayID, index: tile.index))
        }

        // Classify strip corners & gap between Tile 0 and Tile 1 -> returns .stripBackground
        let leftStripMargin = NormalizedPoint(x: 2, y: 995)
        #expect(layout.classifyNormalizedPoint(leftStripMargin) == .stripBackground)

        let gapMidX = (layout.thumbnails[0].normalizedRect.x2 + layout.thumbnails[1].normalizedRect.x1) / 2
        let gapMidY = layout.thumbnails[0].normalizedCenter.y
        #expect(layout.classifyNormalizedPoint(NormalizedPoint(x: gapMidX, y: gapMidY)) == .stripBackground)
    }

    @Test("ClientEnvelope round-trips multi-display media.frame metadata and CommandResultPayload.newDisplayGeneration")
    func wireRoundTripMultiDisplayFrameAndPeekResult() throws {
        let layout = MultiDisplayLayout(
            displays: [display1, display2],
            activeDisplayID: display2.id,
            mouseDisplayID: display1.id,
            isPeekingDisplay: true
        )
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()

        let frameEnvelope = ClientEnvelope.mediaFrame(
            MediaFramePayload(
                frameId: 12,
                captureNtpMs: 1_797_916_200_000,
                displayGeneration: 2,
                widthPx: layout.compositeWidthPx,
                heightPx: layout.compositeHeightPx,
                jpegBase64: "/9j/4AAQSkZJRg==",
                displays: layout.displaySummaries,
                activeDisplayId: display2.id,
                mouseDisplayId: display1.id,
                isPeekingDisplay: true
            )
        )
        let frameData = try encoder.encode(frameEnvelope)
        let frameJSON = try #require(JSONSerialization.jsonObject(with: frameData) as? [String: Any])
        #expect(frameJSON["type"] as? String == "media.frame")
        #expect(frameJSON["activeDisplayId"] as? Int == Int(display2.id))
        #expect(frameJSON["mouseDisplayId"] as? Int == Int(display1.id))
        #expect(frameJSON["isPeekingDisplay"] as? Bool == true)
        #expect((frameJSON["displays"] as? [[String: Any]])?.count == 2)

        let decodedFrame = try decoder.decode(ClientEnvelope.self, from: frameData)
        #expect(decodedFrame == frameEnvelope)
        #expect(decodedFrame.mediaFrameValue?.displays?.count == 2)

        let peekResultEnvelope = ClientEnvelope.commandResult(
            CommandResultPayload(
                commandId: "cmd_peek_202",
                status: .ok,
                detail: "Peeking display 202.",
                axSnapshot: nil,
                newDisplayGeneration: 2
            )
        )
        let resData = try encoder.encode(peekResultEnvelope)
        let resJSON = try #require(JSONSerialization.jsonObject(with: resData) as? [String: Any])
        #expect(resJSON["type"] as? String == "command.result")
        #expect(resJSON["newDisplayGeneration"] as? Int == 2)

        let decodedRes = try decoder.decode(ClientEnvelope.self, from: resData)
        #expect(decodedRes == peekResultEnvelope)
        #expect(decodedRes.commandResultValue?.newDisplayGeneration == 2)
    }
}
