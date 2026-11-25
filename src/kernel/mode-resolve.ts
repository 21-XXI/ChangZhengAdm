/**
 * 模式视图：把内建模式与插件注册模式合到一起。
 *
 * 背景：`ctx.modes.register()` 收到的 `PluginMode` 是带索引签名的松散对象，
 * 而 prompt/label/addsTools 真正生效需要结构化的读取。这个模块只做“读取 + 合并”，
 * 不关心模式来自哪个插件。
 */

export interface RuntimeModeView {
  id: string;
  label: string;
  prompt: string;
  addsTools: string[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** 从任意模式规格里取运行时需要的字段；没有可用 id 返回 null */
export function runtimeModeView(spec: unknown, fallbackId = ''): RuntimeModeView | null {
  const record = asRecord(spec);
  if (!record) return null;
  const id = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : fallbackId;
  if (!id) return null;
  return {
    id,
    label: typeof record.label === 'string' && record.label.trim() ? record.label.trim() : id,
    prompt: typeof record.prompt === 'string' ? record.prompt : '',
    addsTools: Array.isArray(record.addsTools)
      ? record.addsTools.filter((item): item is string => typeof item === 'string' && item.length > 0)
      : [],
  };
}

/**
 * 合并模式：内建模式提供字段默认值，插件注册的模式覆盖同名 id。
 * 可用性规则：always 里的 id 一定可用；其余只有插件注册过才可用
 * （所以禁用 mode-ptc / mode-long-horizon 插件时对应模式会消失）。
 */
export function mergeRuntimeModes(
  native: unknown[],
  registered: unknown[],
  always: string[] = ['standard'],
): RuntimeModeView[] {
  const nativeById = new Map<string, RuntimeModeView>();
  for (const spec of native) {
    const view = runtimeModeView(spec);
    if (view) nativeById.set(view.id, view);
  }
  const registeredById = new Map<string, RuntimeModeView>();
  for (const spec of registered) {
    const view = runtimeModeView(spec);
    if (view) registeredById.set(view.id, view);
  }

  const ids = new Set<string>(always);
  for (const id of registeredById.keys()) ids.add(id);

  const merged: RuntimeModeView[] = [];
  for (const id of ids) {
    const view = registeredById.get(id) ?? nativeById.get(id);
    if (view) merged.push(view);
  }
  return merged;
}
