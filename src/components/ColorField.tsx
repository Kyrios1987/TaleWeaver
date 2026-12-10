// 取色器：一颗色块 + 点开的浮层（自带 HSV 取色板 / 色相滑条 / 十六进制输入）
//
// 为什么不用原生 <input type="color">：那是浏览器级弹窗，位置由 WebView2 自己算，
// 窗口没全屏时会被丢到窗口外面（1.8.1 修的就是这个）。改成 portal 到 body 的
// 浮层后，位置由 TbPop 夹在窗口可视区内，窗口怎么缩放都不会越界。
import { useEffect, useRef, useState } from "react";
import TbPop from "./TbPop";

interface Props {
  /** 当前生效色（#rrggbb），既是色块底色，也是取色器的起点 */
  value: string;
  /** 右侧文案，例如「默认」「跟随主题」或色值本身 */
  text: string;
  /** 无障碍名 */
  label: string;
  onChange: (hex: string) => void;
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/** 接受 #abc / #aabbcc / abc / aabbcc，统一成小写 #aabbcc；非法返回 null */
export function parseHex(input: string): string | null {
  const raw = input.trim().replace(/^#/, "");
  if (/^[0-9a-f]{3}$/i.test(raw)) {
    const [r, g, b] = raw.split("");
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  if (/^[0-9a-f]{6}$/i.test(raw)) return `#${raw}`.toLowerCase();
  return null;
}

function rgbOf(hex: string): [number, number, number] {
  const h = parseHex(hex) ?? "#000000";
  return [
    parseInt(h.slice(1, 3), 16),
    parseInt(h.slice(3, 5), 16),
    parseInt(h.slice(5, 7), 16),
  ];
}

const toHex = (n: number) => Math.round(clamp01(n / 255) * 255).toString(16).padStart(2, "0");

/** 色相 0~360、饱和 0~1、明度 0~1 */
function hexToHsv(hex: string): { h: number; s: number; v: number } {
  const [r255, g255, b255] = rgbOf(hex);
  const r = r255 / 255;
  const g = g255 / 255;
  const b = b255 / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

function hsvToHex(h: number, s: number, v: number): string {
  const c = v * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const m = v - c;
  let rgb: [number, number, number];
  if (hp < 1) rgb = [c, x, 0];
  else if (hp < 2) rgb = [x, c, 0];
  else if (hp < 3) rgb = [0, c, x];
  else if (hp < 4) rgb = [0, x, c];
  else if (hp < 5) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return `#${toHex((rgb[0] + m) * 255)}${toHex((rgb[1] + m) * 255)}${toHex((rgb[2] + m) * 255)}`;
}

export default function ColorField({ value, text, label, onChange }: Props) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [hue, setHue] = useState(0);
  const [sat, setSat] = useState(0);
  const [bright, setBright] = useState(0);
  const [draft, setDraft] = useState(value);
  const svRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  // 每次打开都从当前生效色重新起步（主题换了、外部恢复了默认都要重新对齐）
  useEffect(() => {
    if (!anchor) return;
    const { h, s, v } = hexToHsv(value);
    setHue(h);
    setSat(s);
    setBright(v);
    setDraft(value);
  }, [anchor, value]);

  const commit = (h: number, s: number, v: number) => {
    const hex = hsvToHex(h, s, v);
    setHue(h);
    setSat(s);
    setBright(v);
    setDraft(hex);
    onChange(hex);
  };

  const pickAt = (clientX: number, clientY: number) => {
    const box = svRef.current;
    if (!box) return;
    const r = box.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    commit(hue, clamp01((clientX - r.left) / r.width), 1 - clamp01((clientY - r.top) / r.height));
  };

  const hueColor = hsvToHex(hue, 1, 1);

  return (
    <>
      <button
        type="button"
        className="tw-color"
        aria-label={label}
        title={label}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      >
        <span className="tw-color-chip" style={{ background: value }} />
        <span className="tw-color-text">{text}</span>
      </button>

      {anchor && (
        <TbPop anchor={anchor} onClose={() => setAnchor(null)} className="tw-pop-cpick">
          <div className="tw-cpick" data-testid="color-picker">
            <div
              className="tw-cpick-sv"
              ref={svRef}
              style={{
                backgroundImage: `linear-gradient(to top, #000, rgba(0, 0, 0, 0)), linear-gradient(to right, #fff, ${hueColor})`,
              }}
              onPointerDown={(e) => {
                e.preventDefault();
                dragging.current = true;
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {
                  // 合成事件的 pointerId 可能不处于活动状态，捕获失败不影响取色
                }
                pickAt(e.clientX, e.clientY);
              }}
              onPointerMove={(e) => {
                if (dragging.current) pickAt(e.clientX, e.clientY);
              }}
              onPointerUp={() => {
                dragging.current = false;
              }}
              onPointerCancel={() => {
                dragging.current = false;
              }}
            >
              <span
                className="tw-cpick-dot"
                style={{ left: `${sat * 100}%`, top: `${(1 - bright) * 100}%` }}
              />
            </div>

            <input
              className="tw-cpick-hue"
              type="range"
              min={0}
              max={359}
              step={1}
              value={Math.round(hue)}
              aria-label="色相"
              onChange={(e) => commit(Number(e.target.value), sat, bright)}
            />

            <div className="tw-cpick-foot">
              <span className="tw-cpick-preview" style={{ background: draft }} />
              <input
                className="tw-cpick-hex"
                value={draft}
                aria-label="色值"
                spellCheck={false}
                onChange={(e) => {
                  const next = e.target.value;
                  setDraft(next);
                  const hex = parseHex(next);
                  if (hex) {
                    const { h, s, v } = hexToHsv(hex);
                    setHue(h);
                    setSat(s);
                    setBright(v);
                    onChange(hex);
                  }
                }}
                onBlur={() => {
                  const hex = parseHex(draft);
                  if (!hex) setDraft(value); // 输入非法就退回当前生效色，不留半截脏值
                }}
              />
            </div>
          </div>
        </TbPop>
      )}
    </>
  );
}
