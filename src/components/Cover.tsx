// 封面渲染与封面选择器（书架卡片 / 新建作品窗口 / 作品信息弹窗共用）
//
// 封面两种形态：
//   1. 上传了图片 → 直接显示图片（按卡片比例裁切，不拉伸）
//   2. 没上传 → 纯色底 + 线性图标（不再显示作品名首字）

import {
  COVER_COLORS,
  COVER_ICONS,
  DEFAULT_COVER_COLOR,
  DEFAULT_ICON_COLOR,
  ICON_COLORS,
  ICON_GROUPS,
  iconById,
} from "../covericons";

export interface CoverValue {
  coverColor: string | null;
  icon: string | null;
  iconColor: string | null;
  /** 封面图片的 data URL（未上传为 null） */
  imageUrl: string | null;
}

export function CoverIconSvg({ icon, size }: { icon: string | null; size: number }) {
  const found = iconById(icon);
  if (!found) return null;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: found.body }}
    />
  );
}

/** 封面块：有图用图，没图用「底色 + 图标」 */
export function Cover({ value }: { value: CoverValue }) {
  if (value.imageUrl) {
    return (
      <div className="cover">
        <img src={value.imageUrl} alt="" />
      </div>
    );
  }
  return (
    <div
      className="cover"
      style={{
        background: value.coverColor ?? DEFAULT_COVER_COLOR,
        color: value.iconColor ?? DEFAULT_ICON_COLOR,
      }}
    >
      <CoverIconSvg icon={value.icon} size={44} />
    </div>
  );
}

interface EditorProps {
  value: CoverValue;
  onChange: (next: Partial<CoverValue>) => void;
  onPickImage: () => void;
  onClearImage: () => void;
  busy?: boolean;
}

/** 封面选择器：底色 / 图标 / 图标色 / 上传封面 */
export function CoverEditor({ value, onChange, onPickImage, onClearImage, busy }: EditorProps) {
  return (
    <div className="cover-editor">
      <div className="ce-block">
        <div className="ce-label">封面底色</div>
        <div className="ce-swatches">
          {COVER_COLORS.map((c) => (
            <button
              key={c.value}
              type="button"
              className={`ce-swatch${value.coverColor === c.value ? " on" : ""}`}
              style={{ background: c.value }}
              title={c.name}
              onClick={() => onChange({ coverColor: c.value })}
            />
          ))}
        </div>
      </div>

      <div className="ce-block">
        <div className="ce-label">图标</div>
        {ICON_GROUPS.map((group) => (
          <div key={group} className="ce-icon-group">
            <div className="ce-group-name">{group}</div>
            <div className="ce-icons">
              {COVER_ICONS.filter((i) => i.group === group).map((i) => (
                <button
                  key={i.id}
                  type="button"
                  className={`ce-icon${value.icon === i.id ? " on" : ""}`}
                  title={i.name}
                  onClick={() => onChange({ icon: i.id })}
                >
                  <CoverIconSvg icon={i.id} size={22} />
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>

      <div className="ce-block">
        <div className="ce-label">图标颜色</div>
        <div className="ce-swatches">
          {ICON_COLORS.map((c) => (
            <button
              key={c.value}
              type="button"
              className={`ce-swatch${value.iconColor === c.value ? " on" : ""}`}
              style={{ background: c.value }}
              title={c.name}
              onClick={() => onChange({ iconColor: c.value })}
            />
          ))}
        </div>
      </div>

      <div className="ce-block">
        <div className="ce-label">封面图片（可选，优先于底色与图标）</div>
        <div className="ce-image-ops">
          <button type="button" onClick={onPickImage} disabled={busy}>
            {value.imageUrl ? "更换图片" : "上传封面…"}
          </button>
          {value.imageUrl && (
            <button type="button" onClick={onClearImage} disabled={busy}>
              去掉图片
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
