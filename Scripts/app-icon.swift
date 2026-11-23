import CoreGraphics
import AppKit
import ImageIO
import UniformTypeIdentifiers

let size = 1024
let cs = CGColorSpace(name: CGColorSpace.sRGB)!
let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8,
                    bytesPerRow: size * 4, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
func color(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1) -> CGColor {
    CGColor(srgbRed: r, green: g, blue: b, alpha: a)
}
func rounded(_ x: CGFloat, _ y: CGFloat, _ width: CGFloat, _ height: CGFloat, _ radius: CGFloat) -> CGPath {
    CGPath(roundedRect: CGRect(x: x, y: y, width: width, height: height),
           cornerWidth: radius, cornerHeight: radius, transform: nil)
}
func gradient(_ colors: [CGColor], from: CGPoint, to: CGPoint) {
    ctx.drawLinearGradient(CGGradient(colorsSpace: cs, colors: colors as CFArray, locations: nil)!,
                           start: from, end: to, options: [.drawsBeforeStartLocation,.drawsAfterEndLocation])
}
let base = rounded(86, 100, 852, 852, 205)
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -15), blur: 52, color: color(0.01,0.03,0.07,0.42))
ctx.setFillColor(color(0.08,0.13,0.23))
ctx.addPath(base)
ctx.fillPath()
ctx.restoreGState()
ctx.saveGState()
ctx.addPath(base)
ctx.clip()
gradient([color(0.25,0.49,0.82),color(0.10,0.19,0.40),color(0.045,0.09,0.18)],
         from: CGPoint(x: 188, y: 960), to: CGPoint(x: 771, y: 95))
ctx.setStrokeColor(color(0.82,0.94,1,0.30))
ctx.setLineWidth(4)
ctx.addPath(rounded(89, 103, 846, 846, 202))
ctx.strokePath()
ctx.restoreGState()

let chart = rounded(223, 270, 578, 524, 110)
ctx.saveGState()
ctx.setShadow(offset: CGSize(width: 0, height: -10), blur: 35, color: color(0.02,0.07,0.15,0.47))
ctx.setFillColor(color(0.20,0.36,0.63))
ctx.addPath(chart)
ctx.fillPath()
ctx.restoreGState()
ctx.saveGState()
ctx.addPath(chart)
ctx.clip()
gradient([color(0.52,0.69,0.94,0.95),color(0.15,0.26,0.49,0.94)],
         from: CGPoint(x: 297, y: 773), to: CGPoint(x: 780, y: 195))
ctx.setStrokeColor(color(0.80,0.92,1,0.43))
ctx.setLineWidth(4)
ctx.addPath(rounded(225, 272, 574, 520, 108))
ctx.strokePath()
ctx.restoreGState()

for (x,height,brightness) in [(CGFloat(327),CGFloat(139),CGFloat(0.60)),(468,230,0.80),(609,332,1.0)] {
    ctx.saveGState()
    ctx.addPath(rounded(x, 365, 88, height, 26))
    ctx.clip()
    gradient([color(0.88,0.98,1,brightness),color(0.52,0.79,1,brightness)],
             from: CGPoint(x:x,y:365+height), to: CGPoint(x:x,y:365))
    ctx.restoreGState()
}
let out = URL(fileURLWithPath: CommandLine.arguments[1])
let dest = CGImageDestinationCreateWithURL(out as CFURL, UTType.png.identifier as CFString, 1, nil)!
CGImageDestinationAddImage(dest, ctx.makeImage()!, nil)
guard CGImageDestinationFinalize(dest) else { exit(1) }
