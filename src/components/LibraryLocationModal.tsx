// 作品库位置（文档 07 第 4 节：默认 文档\TaleWeaver，可在设置内改路径 / 迁移）
//
// 迁移 = 移动（复制到新位置并校验 → 成功后删除原库）。
// 当前库为空时不做搬迁，直接把指针指向新位置。

import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "../api/client";
import { errText } from "../errors";
import { useConfirm } from "./panels/PanelKit";

interface Props {
  onClose: () => void;
  onChanged: () => void;
}

export default function LibraryLocationModal({ onClose, onChanged }: Props) {
  const [path, setPath] = useState("");
  const [writable, setWritable] = useState(true);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 1.5.0 C1：库迁移会删原库，必须二次确认
  const { ask, dialog } = useConfirm();

  useEffect(() => {
    api
      .libraryLocation()
      .then((r) => {
        setPath(r.path);
        setWritable(r.writable);
      })
      .catch((e) => setError(errText(e)));
  }, []);

  async function pick() {
    setError(null);
    try {
      const selected = await open({ directory: true, title: "选择新的作品库位置" });
      if (typeof selected === "string") setTarget(selected);
    } catch (e) {
      setError(errText(e));
    }
  }

  async function apply() {
    if (!target || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.setLibraryLocation(target);
      setPath(r.path);
      setTarget("");
      setWritable(true);
      onChanged();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  }

  /** 1.5.0 C1：迁移前二次确认，按可写性区分「移动并删原库」与「只换指针」。 */
  function requestApply() {
    if (!target || busy) return;
    ask({
      title: "更改作品库位置",
      message: writable ? (
        <>
          确定把作品库迁移到「{target}」？现有作品会先复制并校验，成功后<strong>删除原位置的作品库</strong>。
          <span className="tw-confirm-sub">迁移过程中请不要关闭程序或断开该磁盘。</span>
        </>
      ) : (
        <>
          确定把作品库指向「{target}」？当前位置无法写入，<strong>不会搬运任何数据</strong>。
          <span className="tw-confirm-sub">请确认新位置就是原作品库所在目录，否则打开后会是一个空库。</span>
        </>
      ),
      confirmText: writable ? "开始迁移" : "更改位置",
      onConfirm: () => void apply(),
    });
  }

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>作品库位置</h2>

        <label>
          当前位置
          <input value={path} readOnly />
        </label>
        {!writable && (
          <div className="form-error">
            该位置当前无法写入，保存会失败。请更换位置，否则无法新建或保存作品。
          </div>
        )}

        <label>
          新位置（留空则不改动）
          <span className="dir-row">
            <input value={target} readOnly placeholder="未选择" />
            <button type="button" onClick={pick} disabled={busy}>
              选择…
            </button>
          </span>
        </label>

        <p className="confirm-text">
          {writable ? (
            <>
              更改位置会把现有作品<strong>移动</strong>到新位置（复制并校验后删除原库）。
              当前作品库为空时只切换位置，不搬运数据。
            </>
          ) : (
            <>
              当前作品库已无法写入，<strong>不会搬运数据</strong>：只会把作品库指向你新选的位置。
              请选择原作品库所在的目录（若它还在），否则会变成一个空库。
            </>
          )}
        </p>

        {error && <div className="form-error">{error}</div>}

        <div className="modal-actions">
          <button onClick={onClose} disabled={busy}>关闭</button>
          <button className="btn-primary" onClick={requestApply} disabled={!target || busy}>
            {busy ? "迁移中…" : "更改位置"}
          </button>
        </div>
      </div>
      {dialog}
    </div>
  );
}
