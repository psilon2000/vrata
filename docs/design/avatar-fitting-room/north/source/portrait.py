"""North's cranial sections, feature sculpture and swept silver bob."""

from dataclasses import dataclass
from math import asin, cos, exp, pi, sin

from geometry import Surface, colour, interpolate, mix, ring, smoothstep, tint


SKIN = colour("BB7147")
WARM = colour("BC503C")
SHADOW = colour("81432E")
LIGHT = colour("D68A58")
GOLD = colour("FFC56D")


@dataclass(frozen=True)
class FacePalette:
    skin: tuple = SKIN
    warm: tuple = WARM
    shadow: tuple = SHADOW
    light: tuple = LIGHT
    lids: tuple = (colour("9C614F"), colour("C37B55"))
    ink: tuple = colour("361F20")
    brows: tuple = (colour("352127"), colour("664451"))
    lips: tuple = (colour("934638"), colour("BA654B"), colour("68312D"), colour("DA8B68"))
    brow_arch: float = .015
    brow_thickness: float = .014
    brow_height: float = 1.689
    eyeliner: float = 1
    eye_span: float = 1
    eye_opening: float = 1
    eye_rise: float = .010
    eye_spacing: float = .073
    lip_width: float = .057
    lip_thickness: float = 1
    smile_corner: float = .015


NORTH = FacePalette()

# Height, half-width, front depth, back depth, longitudinal centre.
SKULL = [
    (1.452, .018, .026, .021, -.048),
    (1.469, .058, .070, .060, -.044),
    (1.492, .087, .093, .083, -.022),
    (1.523, .114, .106, .107, -.006),
    (1.561, .136, .121, .115, .000),
    (1.602, .151, .129, .124, .004),
    (1.640, .151, .138, .138, .006),
    (1.672, .148, .138, .147, .006),
    (1.709, .152, .136, .153, .007),
    (1.748, .148, .127, .150, .009),
    (1.787, .129, .109, .130, .013),
    (1.820, .093, .077, .096, .019),
    (1.844, .041, .038, .046, .025),
    (1.850, .007, .006, .006, .025),
]


def gaussian(value, size):
    return exp(-(value / size) ** 2)


def sculpt(x, z):
    x = abs(x)
    # Zygomatic arch, brow ridge and sockets; bridge blends into the forehead.
    cheek = .021 * gaussian(x - .089, .039) * gaussian(z - 1.594, .028)
    brow = .011 * gaussian(x - .067, .052) * gaussian(z - 1.692, .018)
    socket = -.013 * gaussian(x - .071, .047) * gaussian(z - 1.654, .023)
    bridge = .028 * gaussian(x, .023) * gaussian(z - 1.63, .048)
    tip = .039 * gaussian(x, .027) * gaussian(z - 1.597, .024)
    wing = .019 * gaussian(x - .024, .011) * gaussian(z - 1.586, .013)
    muzzle = .017 * gaussian(x, .061) * gaussian(z - 1.548, .028)
    chin = .013 * gaussian(x, .046) * gaussian(z - 1.485, .017)
    return cheek + brow + socket + bridge + tip + wing + muzzle + chin


def skull_point(z, angle):
    width, front, back, center = interpolate(SKULL, z)
    x = width * sin(angle)
    forward = cos(angle)
    if forward >= 0:
        depth = front * forward ** .72 + sculpt(x, z) * forward ** .45
    else:
        depth = back * forward
    return x, center - depth, z


def face_y(x, z):
    width = interpolate(SKULL, z)[0]
    return skull_point(z, asin(max(-1.0, min(1.0, x / width))))[1]


def skin_tone(x, z, palette):
    cheek = gaussian(abs(x) - .100, .038) * gaussian(z - 1.594, .035)
    nose = gaussian(x, .040) * gaussian(z - 1.588, .024)
    eye = gaussian(abs(x) - .074, .053) * gaussian(z - 1.656, .027)
    under_lip = gaussian(x, .040) * gaussian(z - 1.520, .011)
    jawline = smoothstep(1.533, 1.462, z)
    base = tint(palette.skin, palette.light, .32 * gaussian(x, .105) * gaussian(z - 1.686, .095))
    return tint(tint(base, palette.warm, .58*cheek + .24*nose),
                palette.shadow, .35*eye + .22*under_lip + .23*jawline)


def jaw(point):
    x, y, z = point
    amount = smoothstep(1.455, 1.49, z) * (1 - smoothstep(1.514, 1.565, z))
    amount *= 1 - smoothstep(.04, .12, abs(x))
    return x, y + .003*amount, z - .014*amount


def feature(point, color, closed=None, speaking=None):
    return point, color, closed or point, speaking or point


def face_surface(palette=NORTH, cranial_sections=(33, 48), complexion=None):
    face = Surface()

    def cranial(t, u):
        z = interpolate([(0, 1.452), (.20, 1.525), (.76, 1.728), (1, 1.850)], t)[0]
        angle = 2*pi*u - .30*sin(2*pi*u)
        point = skull_point(z, angle)
        color = tint(palette.skin, skin_tone(point[0], z, palette), smoothstep(.1, .65, cos(angle)))
        if complexion:
            color = complexion(point, angle, color)
        talk = jaw(point) if cos(angle) > .45 else point
        return feature(point, color, speaking=talk)

    face.loft(*cranial_sections, cranial)
    for side in (-1, 1):
        add_eye(face, side, palette)
        add_ear(face, side, palette)
        add_nostril(face, side, palette)
    add_mouth(face, palette)
    return face


def add_eye(face, side, palette):
    center, radius = palette.eye_spacing, .051*palette.eye_span
    white, outer_white = colour("F6E8D6"), colour("AA8B81")
    iris, amber, dark = colour("5E341D"), colour("A86B36"), colour("1A1215")
    upper_lid, lower_lid = palette.lids
    brow_base, brow_light = palette.brows

    def eye_edges(u):
        width = max(.004, 1-u*u)
        mid = 1.6455 + palette.eye_rise*u
        return mid - .019*palette.eye_opening*width**.82, mid + .025*palette.eye_opening*width**.78

    def place(u, z, depth):
        x = side * (center + radius*u)
        return x, face_y(x, z) - depth, z

    def bulge(u, v):
        return .006 + .014 * (1-u*u) * (1-(2*v-1)**2)

    def eye_point(u, v, offset=0):
        lower, upper = eye_edges(u)
        return place(u, mix(lower, upper, v), bulge(u, v) + offset)

    def seam(u, offset=.006):
        lower, upper = eye_edges(u)
        return place(u, mix(lower, upper, .22), offset)

    def behind_lid(u, z):
        meeting = seam(u)[2]
        return place(u, mix(meeting, z, .10), -.008)

    def sclera(v, t):
        u = mix(-1, 1, t)
        gradient = smoothstep(0, .45, v) * (1-smoothstep(.61, 1, v))
        color = tint(outer_white, white, .38 + .62*gradient*(1-u*u))
        point = eye_point(u, v)
        return feature(point, color, closed=behind_lid(u, point[2]))

    face.grid(4, 16, sclera, flip=side < 0)

    def eye_disk(cx, cz, rx, rz, offset, color_at, rings, sides):
        def sample(t, u):
            angle = -u*2*pi
            x = cx + t*rx*cos(angle)
            z = cz + palette.eye_rise*x + t*rz*sin(angle)
            lower, upper = eye_edges(x)
            v = max(.035, min(.965, (z-lower) / (upper-lower)))
            return feature(eye_point(x, v, offset), color_at(t, angle), closed=behind_lid(x, z))
        face.disk(rings, sides, sample, flip=side < 0)

    def iris_color(t, angle):
        threads = .045*sin(12*angle) + .025*cos(7*angle+.5)
        lit = tint(iris, amber, .42 + threads - .18*sin(angle))
        margin = max(1-smoothstep(.45, .59, t), smoothstep(.92, 1, t)*.80)
        return tint(lit, dark, margin)

    # Keep the iris and its highlights inside each sculpted eyelid opening.
    opening = palette.eye_opening
    eye_disk(-.10, 1.649, .52, .020*opening, .0049, iris_color, 5, 22)
    eye_disk(-.24, 1.649 + .008*opening, .062, .0030, .0064, lambda t, a: white, 1, 10)
    eye_disk(.057, 1.649 - .008*opening, .031, .0016, .0064, lambda t, a: tint(white, iris, .45), 1, 8)

    def lid(v, t, upper):
        u = mix(-1.017, 1.017, t)
        lower, top = eye_edges(max(-1, min(1, u)))
        edge = top if upper else lower
        width = (.014 if upper else .011) * (.20 + .80*sin(pi*t)**.55)
        sign = 1 if upper else -1
        z = edge + v*sign*width
        depth = mix(.009, .001, v) + .003*sin(pi*v)*(1-min(abs(u), 1)**2)
        x, y, _ = place(u, z, depth)
        meeting = seam(max(-1, min(1, u)))[2]
        closed_z = mix(meeting, z, v) if upper else mix(meeting, z, v*.65)
        closed_depth = mix(.0065, .0001, v) + .002*sin(pi*v)
        closed = (x, face_y(x, closed_z) - closed_depth, closed_z)
        pigment = tint(upper_lid if upper else lower_lid, skin_tone(x, z, palette), smoothstep(0, .9, v))
        return feature((x, y, z), pigment, closed=closed)

    face.grid(3, 16, lambda v, t: lid(v, t, True), flip=side < 0)
    face.grid(3, 16, lambda v, t: lid(v, t, False), flip=side > 0)

    def eyeliner(v, t):
        u = mix(-.98, 1.13, t)
        lower, upper = eye_edges(min(1, u))
        wing = .010 * smoothstep(.8, 1.13, u) * palette.eyeliner
        thickness = mix(.002, .008, smoothstep(-1, .8, u)) * (1-smoothstep(.85, 1.13, u)) * palette.eyeliner
        z = upper + wing + v*thickness
        line = mix(lower, upper, .22) + wing + v*thickness*.57
        return feature(place(u, z, .011), palette.ink, closed=place(u, line, .0085))

    face.grid(2, 16, eyeliner, flip=side < 0)

    def eyebrow(v, t):
        x = mix(.030, .126, t)
        peak = (sin(pi*t) ** .78)*palette.brow_arch + .007*t - .012*smoothstep(.55, 1, t)
        thickness = palette.brow_thickness * (sin(pi*(.10+.89*t))**.55) * mix(1.17, .44, t)
        z = palette.brow_height + peak + thickness*v + (.002 if side == 1 else 0)
        pigment = tint(brow_base, brow_light, .17 + .25*sin(pi*v) + .11*cos(82*t+7*v))
        return feature((side*x, face_y(x, z)-.003-.002*sin(pi*v), z), pigment)

    face.grid(3, 16, eyebrow, flip=side < 0)


def add_mouth(face, palette):
    upper, lower, corners, lip_light = palette.lips
    inside, teeth, tongue = colour("421C23"), colour("F5DFCE"), colour("C26963")

    def lip_line(u):
        return 1.539 + palette.smile_corner*u*u + .0025*u

    def mouth(v, t, layer):
        u = mix(-1, 1, t)
        x = palette.lip_width*u
        width = max(.001, 1-u*u)**.75
        line = lip_line(u)
        cupid = .0037*gaussian(abs(u)-.26, .17)
        if layer == "upper":
            neutral = line + width*(.0016 + v*(.010+cupid)*palette.lip_thickness)
            open_z = neutral + .003*width
            depth = .0024 + width*(.004*sin(pi*v) + .006*(1-v))
            color = tint(upper, corners, .62*abs(u)+.22*(1-v))
        elif layer == "lower":
            neutral = line - width*(.0013 + v*.013*palette.lip_thickness)
            open_z = neutral - .025*width
            depth = .0024 + width*(.004*sin(pi*v) + .007*(1-v))
            color = tint(tint(lower, lip_light, .43*sin(pi*v)), corners, abs(u)*.65)
        else:
            neutral = line + width*mix(-.0021, .0023, v)
            open_z = line + width*mix(-.0268, .0047, v)
            depth, color = .004, inside
        if layer != "inside":
            # Let pigment and thickness die into the face instead of leaving a
            # dark ridge around both lips in side light.
            color = tint(color, skin_tone(x, neutral, palette), .54*smoothstep(.58, 1, v))
        point = (x, face_y(x, neutral) - depth, neutral)
        opened = (x*.93, face_y(x, open_z) - depth - .0008, open_z)
        return feature(point, color, speaking=opened)

    face.grid(3, 18, lambda v, t: mouth(v, t, "inside"))
    face.grid(3, 18, lambda v, t: mouth(v, t, "upper"))
    face.grid(3, 18, lambda v, t: mouth(v, t, "lower"), flip=True)

    def interior(v, t, top):
        u = mix(-.78, .78, t)
        x = .93*palette.lip_width*u
        width = (1-u*u)**.75
        line = lip_line(u)
        z = line + width*mix(-.008, .003, v) if top else line + width*mix(-.025, -.017, v)
        closed = (x, face_y(x, line)+.009, line + (v-.5)*.0002)
        opened = (x, face_y(x, z)-(.0078 if top else .0068), z)
        return feature(closed, teeth if top else tongue, speaking=opened)

    face.grid(2, 12, lambda v, t: interior(v, t, True))
    face.grid(2, 12, lambda v, t: interior(v, t, False))


def add_nostril(face, side, palette):
    def sample(t, u):
        angle = -u*2*pi
        t = max(.002, t)
        radius = max(.002, t)
        x = side*(.024 + .008*radius*cos(angle))
        z = 1.582 + .003*radius*sin(angle) + .0014*radius*cos(angle)
        pigment = tint(colour("64382C"), skin_tone(x, z, palette), smoothstep(.48, 1, t))
        return feature((x, face_y(x, z)-.0022, z), pigment)
    face.disk(2, 12, sample, flip=side < 0)


def add_ear(face, side, palette):
    def sample(t, u):
        angle = -u*2*pi
        x = side*(.143 + .028*t*cos(angle) + .008*t*sin(angle))
        z = 1.618 + .047*t*sin(angle)
        helix = gaussian(t-.83, .14)
        y = -.012 - .012*helix + .025*t*cos(angle)
        pigment = tint(tint(palette.warm, palette.shadow, .47*gaussian(t-.24, .22)), palette.skin, .36+.56*helix)
        return feature((x, y, z), pigment)
    face.disk(4, 14, sample, flip=side < 0)


def hair_surface():
    hair = Surface()
    dark, grey = colour("27242D"), colour("686372")
    ash, silver = colour("817880"), colour("E5D9CF")

    def cap(t, u):
        angle = (u-.5)*2*pi
        side = abs(angle)
        hairline = interpolate([(0, .92), (.30, .89), (.53, .94), (.85, 1.50),
                                (1.13, 2.20), (1.60, 2.30), (2.35, 2.31), (pi, 2.27)], side)[0]
        hairline += .30*gaussian(angle+.52, .35) - .16*gaussian(angle-1.18, .22)
        hairline += .019*sin(angle*8)*smoothstep(.7, 1.3, side)
        flow = angle + (1-t)**.91*.86*gaussian(angle-.08, 1.18)
        phi = mix(.016, hairline, t)
        strand = 19*angle - 5.7*t + 2.0*cos(3*angle)
        sweep = angle + 1.25*t**1.8 - .47
        streak = gaussian(sweep, .50) * (1-smoothstep(1.22, 1.74, side))
        ridge = .020*streak*sin(pi*t)**.80
        rib = (.0018*cos(strand) + .0008*sin(2*strand+.5))*smoothstep(0, .32, t) + ridge
        flare = smoothstep(1.50, 2.03, phi) * (1-smoothstep(2.03, 2.38, phi))
        wx = .173*sin(phi) + .026*flare + rib
        depth = mix(.160, .177, smoothstep(-.1, .8, -cos(angle)))
        wy = depth*sin(phi) + .018*flare + rib
        x = .009*(1-t)**2 + wx*sin(angle)
        y = .015-wy*cos(angle)
        z = 1.658+(.227+rib)*cos(phi) - .028*smoothstep(1.75, 2.28, phi)
        z += .003*t**4*sin(9*angle)
        pigment = tint(dark, grey, .31+.20*(1-t)+.12*cos(strand))
        pigment = tint(pigment, ash, .25*gaussian(angle-.58, .38))
        lock_color = tint(ash, silver, .64+.14*cos(28*sweep)+.12*cos(11*flow-5*t))
        pigment = tint(pigment, lock_color, smoothstep(.16, .76, streak)*smoothstep(.04, .39, t))
        return (x, y, z), pigment

    hair.grid(19, 60, cap, wrap=True, flip=True)
    return hair


def earrings():
    jewelry = Surface()
    for x, y, z in [(-.162, -.039, 1.559), (.160, -.041, 1.562)]:
        ring(jewelry, (x, y, z), (.013, .024), .0044, GOLD, 16, 5, pitch=.14)
    return jewelry
