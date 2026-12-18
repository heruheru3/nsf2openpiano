"""nsf2openpiano アプリアイコン（build/icon.ico / build/icon.png）を描画する。

2048x2048 で描いて縮小する（スーパーサンプリング）。
デザイン: 濃紺の角丸背景 + 金色の連結八分音符 + ピアノ鍵盤 + 8-bit パルス波
"""
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

OUT_DIR = Path(__file__).resolve().parent
S = 2048  # 描画解像度


def _japanese_font_path():
    """日本語フォント（Windows 標準）を探す。無ければ None（英語表記にフォールバック）"""
    for base in (Path("C:/Windows/Fonts"), Path("/usr/share/fonts")):
        if not base.exists():
            continue
        for name in ("meiryo.ttc", "YuGothM.ttc", "msgothic.ttc", "NotoSansJP-Regular.otf", "NotoSansCJK-Regular.ttc"):
            candidate = base / name
            if candidate.exists():
                return str(candidate)
    return None


def make_splash():
    """portable exe の展開中に表示するスプラッシュ画像（BMP）を作る"""
    W, H = 480, 300
    top, bottom = (22, 34, 64), (8, 12, 24)
    splash = Image.new("RGB", (W, H))
    d = ImageDraw.Draw(splash)
    for y in range(H):
        t = y / (H - 1)
        d.line([(0, y), (W, y)], fill=tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3)))

    # 暖色グロー
    glow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(glow).ellipse([W * 0.26, 10, W * 0.74, 210], fill=(255, 190, 70, 52))
    glow = glow.filter(ImageFilter.GaussianBlur(38))
    splash = Image.alpha_composite(splash.convert("RGBA"), glow)

    # アイコン（中央上）
    icon_path = OUT_DIR / "icon.png"
    if icon_path.exists():
        icon = Image.open(icon_path).convert("RGBA").resize((116, 116), Image.LANCZOS)
        splash.alpha_composite(icon, ((W - 116) // 2, 28))

    splash = splash.convert("RGB")
    d = ImageDraw.Draw(splash)
    font_path = _japanese_font_path()
    ja = font_path is not None

    def load_font(size):
        if ja:
            try:
                return ImageFont.truetype(font_path, size, index=0)
            except Exception:
                pass
        return ImageFont.load_default()

    title = "nsf2openpiano"
    if ja:
        sub = "起動しています… しばらくお待ちください"
        small = "初回起動は展開のため時間がかかることがあります"
    else:
        sub = "Starting nsf2openpiano..."
        small = "First launch may take a while."

    def center_text(y, text, font, fill):
        bbox = d.textbbox((0, 0), text, font=font)
        w = bbox[2] - bbox[0]
        d.text(((W - w) // 2, y), text, font=font, fill=fill)

    center_text(158, title, load_font(27), (244, 247, 252))
    center_text(203, sub, load_font(15), (190, 202, 222))
    center_text(233, small, load_font(12), (120, 134, 158))

    splash.save(OUT_DIR / "splash.bmp")
    print("wrote", OUT_DIR / "splash.bmp")


def p(v):
    """0..1 の相対座標をピクセルに"""
    return v * S


def rounded_mask(radius):
    m = Image.new("L", (S, S), 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, S - 1, S - 1], radius=radius, fill=255)
    return m


def rotated_ellipse(canvas, cx, cy, rx, ry, angle, fill):
    layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ImageDraw.Draw(layer).ellipse([cx - rx, cy - ry, cx + rx, cy + ry], fill=fill)
    layer = layer.rotate(angle, center=(cx, cy), resample=Image.BICUBIC)
    canvas.alpha_composite(layer)


def main():
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    # --- 背景: 縦グラデーションの角丸スクエア ---
    top = (22, 34, 64)
    bottom = (8, 12, 24)
    grad = Image.new("RGB", (1, S))
    for y in range(S):
        t = y / (S - 1)
        grad.putpixel(
            (0, y),
            tuple(int(top[i] + (bottom[i] - top[i]) * t) for i in range(3)),
        )
    grad = grad.resize((S, S))
    corner_radius = int(S * 0.205)
    mask = rounded_mask(corner_radius)
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    bg = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    bg.paste(grad, (0, 0), mask)
    img.alpha_composite(bg)

    # --- 中央の暖色グロー ---
    glow = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    ImageDraw.Draw(glow).ellipse([p(0.16), p(0.08), p(0.84), p(0.74)], fill=(255, 190, 70, 92))
    glow = glow.filter(ImageFilter.GaussianBlur(S * 0.11))
    glow.putalpha(ImageChops.multiply(glow.getchannel("A"), mask))
    img.alpha_composite(glow)

    # --- ピアノ鍵盤（下部）---
    key_left, key_right = p(0.10), p(0.90)
    key_top, key_bottom = p(0.795), p(0.905)
    keys = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    kd = ImageDraw.Draw(keys)
    kd.rounded_rectangle(
        [key_left, key_top, key_right, key_bottom],
        radius=p(0.018),
        fill=(244, 241, 232, 255),
    )
    white_count = 14
    white_w = (key_right - key_left) / white_count
    # 白鍵の区切り
    for i in range(1, white_count):
        x = key_left + white_w * i
        kd.line([x, key_top + p(0.012), x, key_bottom - p(0.012)], fill=(196, 190, 176, 255), width=int(p(0.004)))
    # 黒鍵（1 オクターブ = 白鍵 7 本、黒鍵は境界 1,2,4,5,6 の位置）
    black_w = white_w * 0.62
    for i in range(white_count - 1):
        if (i % 7) in (0, 1, 3, 4, 5):
            cx = key_left + white_w * (i + 1)
            kd.rounded_rectangle(
                [cx - black_w / 2, key_top, cx + black_w / 2, key_top + p(0.062)],
                radius=p(0.006),
                fill=(21, 26, 40, 255),
            )
    # 鍵盤の上端にハイライト
    kd.line([key_left + p(0.02), key_top + 1, key_right - p(0.02), key_top + 1], fill=(255, 255, 255, 180), width=int(p(0.003)))
    clip = rounded_mask(corner_radius)
    keys.putalpha(ImageChops.multiply(keys.getchannel("A"), clip))
    img.alpha_composite(keys)

    # --- 金色の連結八分音符（中央）---
    gold = (255, 208, 84, 255)
    gold_shadow = (186, 124, 22, 255)
    gold_hi = (255, 236, 160, 255)
    # 左ヘッド（右下がり）・右ヘッド
    lh = (p(0.345), p(0.650), p(0.112), p(0.086), -20)
    rh = (p(0.700), p(0.600), p(0.112), p(0.086), -20)
    # ステムとビームの頂点（平行四辺形）
    stem_w = p(0.052)
    lstem_x = p(0.437)  # 左ステム中心
    rstem_x = p(0.752)  # 右ステム中心
    ltop, rtop = p(0.300), p(0.238)
    beam_h = p(0.075)

    def draw_notes(dx, dy, head_color, body_color, hi_color=None):
        layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
        ld = ImageDraw.Draw(layer)
        # ステム
        ld.rectangle(
            [lstem_x - stem_w / 2 + dx, ltop + dy, lstem_x + stem_w / 2 + dx, p(0.660) + dy],
            fill=body_color,
        )
        ld.rectangle(
            [rstem_x - stem_w / 2 + dx, rtop + dy, rstem_x + stem_w / 2 + dx, p(0.610) + dy],
            fill=body_color,
        )
        # ビーム（傾いた帯）
        ld.polygon(
            [
                (lstem_x - stem_w / 2 + dx, ltop + dy),
                (rstem_x + stem_w / 2 + dx, rtop + dy),
                (rstem_x + stem_w / 2 + dx, rtop + beam_h + dy),
                (lstem_x - stem_w / 2 + dx, ltop + beam_h + dy),
            ],
            fill=body_color,
        )
        # ヘッド
        rotated_ellipse(layer, lh[0] + dx, lh[1] + dy, lh[2], lh[3], lh[4], head_color)
        rotated_ellipse(layer, rh[0] + dx, rh[1] + dy, rh[2], rh[3], rh[4], head_color)
        if hi_color is not None:
            # ヘッド上部のツヤ
            rotated_ellipse(layer, lh[0] - p(0.018) + dx, lh[1] - p(0.030) + dy, lh[2] * 0.52, lh[3] * 0.34, lh[4], hi_color)
            rotated_ellipse(layer, rh[0] - p(0.018) + dx, rh[1] - p(0.030) + dy, rh[2] * 0.52, rh[3] * 0.34, rh[4], hi_color)
        layer.putalpha(ImageChops.multiply(layer.getchannel("A"), clip))
        img.alpha_composite(layer)

    # 影 → 本体 → ハイライト
    draw_notes(p(0.010), p(0.016), gold_shadow, gold_shadow)
    draw_notes(0, 0, gold, gold)
    draw_notes(p(0.004), p(-0.004), gold, gold, gold_hi)

    # --- 8-bit パルス波（左上）---
    wave_color = (114, 231, 249, 255)
    wave_layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    wd = ImageDraw.Draw(wave_layer)
    pts = [
        (0.170, 0.300),
        (0.205, 0.300),
        (0.205, 0.215),
        (0.255, 0.215),
        (0.255, 0.300),
        (0.305, 0.300),
        (0.305, 0.215),
        (0.355, 0.215),
    ]
    wd.line([(p(x), p(y)) for x, y in pts], fill=wave_color, width=int(p(0.022)), joint="curve")
    wave_layer.putalpha(ImageChops.multiply(wave_layer.getchannel("A"), clip))
    img.alpha_composite(wave_layer)

    # --- 出力 ---
    master = img.resize((1024, 1024), Image.LANCZOS)
    master.save(OUT_DIR / "icon.png")

    ico_sizes = [16, 24, 32, 48, 64, 128, 256]
    master.save(
        OUT_DIR / "icon.ico",
        format="ICO",
        sizes=[(s, s) for s in ico_sizes],
    )

    # プレビュー用の一覧（256/128/64/48/32/16 を横に並べたもの）
    preview = Image.new("RGBA", (256 + 128 + 64 + 48 + 32 + 16 + 6 * 24, 280), (30, 30, 34, 255))
    x = 12
    for s in [256, 128, 64, 48, 32, 16]:
        icon = master.resize((s, s), Image.LANCZOS)
        preview.alpha_composite(icon, (x, 12 + (256 - s) // 2))
        x += s + 24
    preview.save(OUT_DIR / "icon-preview.png")
    print("wrote", OUT_DIR / "icon.ico", "and", OUT_DIR / "icon.png", OUT_DIR / "icon-preview.png")

    make_splash()


if __name__ == "__main__":
    main()
