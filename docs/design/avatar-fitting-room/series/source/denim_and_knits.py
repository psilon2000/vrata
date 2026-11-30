"""Canvas' work jacket, Signal's funnel neck and Harbor's folded fisherman knit."""

from math import cos, pi, sin

from clothing import body, front_depth, weave
from geometry import Surface, interpolate, mix, smoothstep, tint
from portrait_series import pigments
from wardrobe import chest_weights, neck_weights


DENIM = pigments("192F46", "4C7597")
COBALT = pigments("142C5D", "335FBC")
KNIT = pigments("242632", "555967")

# The same shoulder joints carry three different silhouettes.
JACKET = [
    (.864, .006, .004, .005), (.895, .132, .078, .071), (.955, .228, .131, .106),
    (1.09, .252, .152, .124), (1.209, .270, .150, .130), (1.259, .261, .130, .130),
    (1.307, .195, .094, .105), (1.345, .078, .065, .069),
]
FUNNEL = [
    (.864, .006, .004, .004), (.899, .113, .069, .068), (.964, .192, .118, .095),
    (1.067, .205, .133, .108), (1.206, .231, .125, .116), (1.258, .245, .107, .111),
    (1.308, .174, .075, .088), (1.345, .089, .069, .076),
]
PULLOVER = [
    (.864, .007, .004, .005), (.912, .153, .094, .081), (.961, .209, .131, .110),
    (1.085, .243, .159, .123), (1.196, .259, .148, .126), (1.251, .245, .128, .127),
    (1.299, .192, .099, .099), (1.345, .090, .075, .081),
]


def twill_folds(x, z):
    return .0025*cos(63*x+33*z)*sin(9*z)**2


def denim_jacket(palette):
    surface = body(JACKET, DENIM, palette, twill_folds)
    deep, wash = DENIM
    linen, binding, thread = pigments("EADFC9", "B6A99A", "BD895A")

    def shirt(t, u):
        side = 2*u-1
        neckline = 1.286+.026*side**2
        z = mix(.919, neckline, t)
        x = side*interpolate([(.919, .019), (1.03, .033), (1.244, .070), (1.315, .066)], z)[0]
        y = front_depth(JACKET, x, z)-.009-.002*sin(pi*u)
        dye = tint(linen, binding, .15+.49*smoothstep(.956, 1, t)+.075*cos(60*x))
        return (x, y, z), dye, chest_weights(z)

    def neckline_skin(t, u):
        side = 2*u-1
        z = mix(1.286+.026*side**2, 1.366, t)
        x = side*mix(.068, .050, t)
        base = front_depth(JACKET, x, z)-.008
        # Tuck the upper edge into the neck, below the turned denim collar.
        y = mix(base, -.048+.027*side**2, smoothstep(1.346, 1.366, z))
        dye = tint(palette.skin, palette.shadow, .19*side**2)
        return (x, y, z), dye, chest_weights(z)

    def flap(t, u, side):
        x = side*mix(.086, .197, u)
        z = 1.188 + .027*t + .022*(2*u-1)**2
        y = front_depth(JACKET, x, z)-.009-.005*sin(pi*t)
        dye = tint(deep, wash, .74-.4*smoothstep(.84, 1, t)+.18*sin(pi*t))
        return (x, y, z), dye, chest_weights(z)

    def pocket(t, u, side):
        x = side*mix(.094, .191, u)
        z = 1.103 + .102*t + .020*(2*u-1)**2
        y = front_depth(JACKET, x, z)-.006-.004*sin(pi*u)
        dye = weave(deep, wash, x, z, .44+.27*sin(pi*u)-.27*(1-smoothstep(.02, .11, u)))
        return (x, y, z), dye, chest_weights(z)

    def collar(t, u, side):
        x = side*mix(mix(.054, .080, u), mix(.096, .167, u), t)
        z = mix(1.342-.017*u, 1.219+.078*u, t)
        y = front_depth(JACKET, x, z)-.011-.018*sin(pi*t*.86)*sin(pi*u*.90)
        dye = weave(deep, wash, x, z, .67-.33*smoothstep(.82, 1, u))
        return (x, y, z), dye, chest_weights(z)

    def topstitch(t, u, side):
        z = mix(.943, 1.244, t)
        x = side*(mix(.027, .075, t)+.002*u)
        y = front_depth(JACKET, x, z)-twill_folds(x, z)-.005
        dye = tint(wash, thread, .78 if int(t*46) % 2 == 0 else .30)
        return (x, y, z), dye, chest_weights(z)

    surface.grid(15, 8, shirt)
    surface.grid(5, 8, neckline_skin)
    for side in (-1, 1):
        surface.grid(4, 8, lambda t, u: pocket(t, u, side), flip=side < 0)
        surface.grid(3, 8, lambda t, u: flap(t, u, side), flip=side < 0)
        surface.grid(8, 5, lambda t, u: collar(t, u, side), flip=side > 0)
        surface.grid(46, 1, lambda t, u: topstitch(t, u, side), flip=side < 0)
    return surface


def jacket_fasteners():
    fasteners = Surface()
    rim, brass = pigments("62504A", "C5A27C")
    for x0, z0 in [(-.136, 1.206), (.136, 1.206), (.048, 1.053), (.032, .970)]:
        def sample(r, u):
            angle = -2*pi*u
            x = x0+.0072*r*cos(angle)
            z = z0+.0072*r*sin(angle)
            y = front_depth(JACKET, x, z)-.016-.0035*(1-r*r)
            return (x, y, z), tint(rim, brass, .75-.47*smoothstep(.70, 1, r)), chest_weights(z)

        fasteners.disk(2, 10, sample)
    return fasteners


def collar_ribbing(surface, fabric, profile, rolled):
    shadow, yarn = fabric

    def collar(t, u):
        theta = 2*pi*u
        width, depth, z = interpolate(profile, t)
        if not rolled:
            # Split-front funnel: a shallow dip rises towards the ears.
            z -= .048*cos(theta)**8 * smoothstep(.11, .66, t)*smoothstep(-.01, .60, cos(theta))
        rib = cos(32*theta+2.2*t)
        ridge = .0022*rib*smoothstep(.04, .29, t)
        x = (width+ridge)*sin(theta)
        y = .004-(depth+ridge)*cos(theta)
        dye = tint(shadow, yarn, .52+.22*rib+.09*sin(24*t)+.13*cos(theta))
        neck_blend = smoothstep(0, .35, t)
        weights = {bone: w*(1-neck_blend) for bone, w in chest_weights(z).items()}
        weights.update({bone: w*neck_blend for bone, w in neck_weights(z).items()})
        return (x, y, z), dye, weights

    # Final sections curl inward against the neck and close the top edge.
    surface.grid(8, 64, collar, wrap=True)


def signal_top(palette):
    surface = body(FUNNEL, COBALT, palette, lambda x, z: .003*cos(54*x-30*z)*sin(8*z)**2)
    collar_ribbing(surface, COBALT, [
        (0, .099, .083, 1.326), (.35, .086, .080, 1.372),
        (.72, .085, .076, 1.454), (.90, .077, .073, 1.469), (1, .054, .057, 1.456),
    ], rolled=False)
    return surface


def harbor_knit(palette):
    def knit_folds(x, z):
        return .0034*cos(113*x+3*sin(18*z))+.0017*cos(47*z-14*x)

    surface = body(PULLOVER, KNIT, palette, knit_folds)
    collar_ribbing(surface, KNIT, [
        (0, .089, .083, 1.326), (.26, .105, .091, 1.356),
        (.63, .100, .086, 1.416), (.82, .087, .078, 1.439), (1, .054, .058, 1.424),
    ], rolled=True)
    return surface
