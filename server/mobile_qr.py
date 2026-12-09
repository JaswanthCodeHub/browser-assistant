"""Pure-Python ISO-18004 Byte-mode QR Code (ECC-L, Versions 1-9) SVG encoder."""
from base64 import b64encode
from dataclasses import dataclass

# (version, total_codewords, data_codewords_per_block, num_blocks, ecc_per_block, align_centers)
_VERSION_SPECS: tuple[tuple[int, int, int, int, int, tuple[int, ...]], ...] = (
    (1, 26, 19, 1, 7, ()),
    (2, 44, 34, 1, 10, (6, 18)),
    (3, 70, 55, 1, 15, (6, 22)),
    (4, 100, 80, 1, 20, (6, 26)),
    (5, 134, 108, 1, 26, (6, 30)),
    (6, 172, 68, 2, 18, (6, 34)),
    (7, 196, 78, 2, 20, (6, 22, 38)),
    (8, 242, 97, 2, 24, (6, 24, 42)),
    (9, 292, 116, 2, 30, (6, 26, 46)),
)

_GF_EXP = [0] * 512
_GF_LOG = [0] * 256
_val = 1
for _i in range(255):
    _GF_EXP[_i] = _val
    _GF_LOG[_val] = _i
    _val <<= 1
    if _val & 0x100:
        _val ^= 0x11D
for _i in range(255, 512):
    _GF_EXP[_i] = _GF_EXP[_i - 255]


def _gf_mul(x: int, y: int) -> int:
    if x == 0 or y == 0:
        return 0
    return _GF_EXP[_GF_LOG[x] + _GF_LOG[y]]


def _rs_generator(degree: int) -> list[int]:
    poly = [1]
    for i in range(degree):
        nxt = [0] * (len(poly) + 1)
        factor = _GF_EXP[i]
        for j, coef in enumerate(poly):
            nxt[j] ^= coef
            nxt[j + 1] ^= _gf_mul(coef, factor)
        poly = nxt
    return poly


def rs_encode_block(data: list[int], ecc_count: int) -> list[int]:
    """Compute Reed-Solomon error-correction codewords over GF(256)."""
    gen = _rs_generator(ecc_count)
    buf = list(data) + [0] * ecc_count
    for i in range(len(data)):
        coef = buf[i]
        if coef != 0:
            for j in range(1, len(gen)):
                buf[i + j] ^= _gf_mul(gen[j], coef)
    return buf[len(data):]


def _format_bits(mask: int) -> int:
    # ECC Level L = 01
    data = (0b01 << 3) | (mask & 0b111)
    rem = data << 10
    for i in range(14, 9, -1):
        if (rem >> i) & 1:
            rem ^= 0x537 << (i - 10)
    return ((data << 10) | rem) ^ 0x5412


def _version_bits(version: int) -> int:
    rem = version << 12
    for i in range(17, 11, -1):
        if (rem >> i) & 1:
            rem ^= 0x1F25 << (i - 12)
    return (version << 12) | rem


def _mask_condition(mask: int, r: int, c: int) -> bool:
    if mask == 0:
        return (r + c) % 2 == 0
    if mask == 1:
        return r % 2 == 0
    if mask == 2:
        return c % 3 == 0
    if mask == 3:
        return (r + c) % 3 == 0
    if mask == 4:
        return (r // 2 + c // 3) % 2 == 0
    if mask == 5:
        return (r * c) % 2 + (r * c) % 3 == 0
    if mask == 6:
        return ((r * c) % 2 + (r * c) % 3) % 2 == 0
    return ((r + c) % 2 + (r * c) % 3) % 2 == 0


def _penalty_score(mat: list[list[int]]) -> int:
    n = len(mat)
    score = 0
    # Rule 1: runs of 5+ adjacent identical modules
    for r in range(n):
        run = 1
        for c in range(1, n):
            if mat[r][c] == mat[r][c - 1]:
                run += 1
                if run == 5:
                    score += 3
                elif run > 5:
                    score += 1
            else:
                run = 1
    for c in range(n):
        run = 1
        for r in range(1, n):
            if mat[r][c] == mat[r - 1][c]:
                run += 1
                if run == 5:
                    score += 3
                elif run > 5:
                    score += 1
            else:
                run = 1
    # Rule 2: 2x2 blocks
    for r in range(n - 1):
        for c in range(n - 1):
            v = mat[r][c]
            if v == mat[r][c + 1] == mat[r + 1][c] == mat[r + 1][c + 1]:
                score += 3
    # Rule 4: dark ratio deviation from 50%
    dark = sum(sum(row) for row in mat)
    pct = (dark * 100) / (n * n)
    score += int(abs(pct - 50) // 5) * 10
    return score


@dataclass(frozen=True)
class QrMatrixResult:
    version: int
    size: int
    matrix: tuple[tuple[int, ...], ...]


def encode_qr_matrix(text: str) -> QrMatrixResult:
    """Encode a UTF-8 string into an ECC-L QR matrix (Versions 1-9)."""
    payload = text.encode("utf-8")
    spec = None
    for candidate in _VERSION_SPECS:
        data_bytes = candidate[2] * candidate[3]
        # 4 bits mode + 8 bits byte-count + payload bits
        if len(payload) + 2 <= data_bytes:
            spec = candidate
            break
    if spec is None:
        raise ValueError(f"QR payload too long ({len(payload)} bytes; maximum is 228 bytes).")

    version, _total_cw, data_per_block, blocks, ecc_per_block, align_centers = spec
    total_data_cw = data_per_block * blocks
    bits: list[int] = [0, 1, 0, 0]  # Byte mode (0100)
    for shift in range(7, -1, -1):
        bits.append((len(payload) >> shift) & 1)
    for byte in payload:
        for shift in range(7, -1, -1):
            bits.append((byte >> shift) & 1)

    max_bits = total_data_cw * 8
    terminator = min(4, max_bits - len(bits))
    bits.extend([0] * terminator)
    while len(bits) % 8 != 0:
        bits.append(0)

    data_codewords: list[int] = []
    for i in range(0, len(bits), 8):
        val = 0
        for b in bits[i : i + 8]:
            val = (val << 1) | b
        data_codewords.append(val)

    pad_bytes = (0xEC, 0x11)
    pad_idx = 0
    while len(data_codewords) < total_data_cw:
        data_codewords.append(pad_bytes[pad_idx % 2])
        pad_idx += 1

    data_blocks: list[list[int]] = []
    ecc_blocks: list[list[int]] = []
    for b in range(blocks):
        chunk = data_codewords[b * data_per_block : (b + 1) * data_per_block]
        data_blocks.append(chunk)
        ecc_blocks.append(rs_encode_block(chunk, ecc_per_block))

    interleaved: list[int] = []
    for i in range(data_per_block):
        for blk in data_blocks:
            interleaved.append(blk[i])
    for i in range(ecc_per_block):
        for blk in ecc_blocks:
            interleaved.append(blk[i])

    stream_bits: list[int] = []
    for cw in interleaved:
        for shift in range(7, -1, -1):
            stream_bits.append((cw >> shift) & 1)

    size = 17 + 4 * version
    base = [[0] * size for _ in range(size)]
    func = [[False] * size for _ in range(size)]

    def set_fn(r: int, c: int, val: int) -> None:
        if 0 <= r < size and 0 <= c < size:
            base[r][c] = 1 if val else 0
            func[r][c] = True

    def place_finder(top: int, left: int) -> None:
        for dr in range(-1, 8):
            for dc in range(-1, 8):
                r, c = top + dr, left + dc
                if not (0 <= r < size and 0 <= c < size):
                    continue
                if dr in (-1, 7) or dc in (-1, 7):
                    set_fn(r, c, 0)
                elif dr in (0, 6) or dc in (0, 6) or (2 <= dr <= 4 and 2 <= dc <= 4):
                    set_fn(r, c, 1)
                else:
                    set_fn(r, c, 0)

    place_finder(0, 0)
    place_finder(0, size - 7)
    place_finder(size - 7, 0)

    # Alignment patterns
    for r_c in align_centers:
        for c_c in align_centers:
            if (r_c <= 8 and c_c <= 8) or (r_c <= 8 and c_c >= size - 8) or (r_c >= size - 8 and c_c <= 8):
                continue
            for dr in range(-2, 3):
                for dc in range(-2, 3):
                    dark = abs(dr) == 2 or abs(dc) == 2 or (dr == 0 and dc == 0)
                    set_fn(r_c + dr, c_c + dc, 1 if dark else 0)

    # Timing patterns
    for i in range(8, size - 8):
        bit = 1 if i % 2 == 0 else 0
        set_fn(6, i, bit)
        set_fn(i, 6, bit)

    # Reserve format modules & fixed dark module
    for i in range(9):
        if i != 6:
            set_fn(8, i, 0)
            set_fn(i, 8, 0)
    for i in range(size - 8, size):
        set_fn(8, i, 0)
    for i in range(size - 7, size):
        set_fn(i, 8, 0)
    set_fn(size - 8, 8, 1)

    if version >= 7:
        vbits = _version_bits(version)
        for i in range(18):
            bit = (vbits >> i) & 1
            a = size - 11 + (i % 3)
            b = i // 3
            set_fn(a, b, bit)
            set_fn(b, a, bit)

    # Zigzag data bit placement
    bit_idx = 0
    upward = True
    col = size - 1
    while col > 0:
        if col == 6:
            col -= 1
        row_range = range(size - 1, -1, -1) if upward else range(size)
        for r in row_range:
            for c in (col, col - 1):
                if not func[r][c]:
                    base[r][c] = stream_bits[bit_idx] if bit_idx < len(stream_bits) else 0
                    bit_idx += 1
        upward = not upward
        col -= 2

    best_mat = None
    best_score = 10**9
    for mask in range(8):
        cand = [list(row) for row in base]
        for r in range(size):
            for c in range(size):
                if not func[r][c] and _mask_condition(mask, r, c):
                    cand[r][c] ^= 1
        fbits = _format_bits(mask)
        # ISO-18004 format strip placement (bit 14 is MSB at (8,0) & (size-1,8); bit 0 is LSB at (0,8) & (8,size-1))
        for k in range(6):
            bit = (fbits >> k) & 1
            cand[k][8] = bit
            cand[8][size - 1 - k] = bit
        bit6 = (fbits >> 6) & 1
        cand[7][8] = bit6
        cand[8][size - 7] = bit6
        bit7 = (fbits >> 7) & 1
        cand[8][8] = bit7
        cand[8][size - 8] = bit7
        bit8 = (fbits >> 8) & 1
        cand[8][7] = bit8
        cand[size - 7][8] = bit8
        for k in range(9, 15):
            bit = (fbits >> k) & 1
            cand[8][14 - k] = bit
            cand[size - 15 + k][8] = bit

        score = _penalty_score(cand)
        if score < best_score:
            best_score = score
            best_mat = cand

    return QrMatrixResult(
        version=version,
        size=size,
        matrix=tuple(tuple(row) for row in (best_mat or base)),
    )


def render_qr_svg(text: str, *, quiet_zone: int = 4, module_px: int = 5) -> str:
    """Render an ISO-18004 QR code as a crisp self-contained SVG string."""
    encoded = encode_qr_matrix(text)
    dim = (encoded.size + quiet_zone * 2) * module_px
    rects: list[str] = []
    for r, row in enumerate(encoded.matrix):
        for c, cell in enumerate(row):
            if cell:
                x = (c + quiet_zone) * module_px
                y = (r + quiet_zone) * module_px
                rects.append(f'<rect x="{x}" y="{y}" width="{module_px}" height="{module_px}"/>')
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {dim} {dim}" '
        f'width="{dim}" height="{dim}" role="img" aria-label="Mobile pairing QR code" '
        f'shape-rendering="crispEdges">'
        f'<rect width="{dim}" height="{dim}" fill="#ffffff"/>'
        f'<g fill="#111315">{"".join(rects)}</g>'
        f'</svg>'
    )


def render_qr_data_url(text: str) -> str:
    svg = render_qr_svg(text)
    return "data:image/svg+xml;base64," + b64encode(svg.encode("utf-8")).decode("ascii")
