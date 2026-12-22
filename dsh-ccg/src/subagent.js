/** Bridge 0.2.0 one-shot/continuable runs and the 0.2.1+ activation API. */
export function usesActivations(subagents) {
  return typeof subagents?.startActivation === 'function';
}

/** 角色指导保存在首次职责正文中，显式工具隔离按真实 provider 能力执行 */
function prepareSubagentRequest(subagents, provider, request) {
  const capabilities = subagents.getProvider?.(provider)?.capabilities;
  if (capabilities === undefined) {
    return request;
  }
  if (request.toolFilter !== undefined && capabilities.toolFilter !== true) {
    throw new Error(
      `ccg: provider "${provider}" cannot enforce isolateChildren/toolFilter; configure child tools in a native Agent Preset`
    );
  }
  if (request.persona !== undefined && capabilities.persona !== true) {
    const { persona, ...body } = request;
    return { ...body, prompt: [{ type: 'text', text: persona }, ...body.prompt] };
  }
  return request;
}

/** 两代宿主分别读取顶层或 request，两个入口共享同一份工作正文和身份 */
function activate(subagents, provider, request, delivery) {
  const { label, signal, ...body } = request;
  return subagents.startActivation({ ...body, provider, label, request: body, signal, delivery });
}

/** Collect a caller-delivered answer and release its exact run, even on failure. */
export async function collectSubagentResult(subagents, provider, request) {
  request = prepareSubagentRequest(subagents, provider, request);
  const { signal } = request;
  signal?.throwIfAborted();
  const run = usesActivations(subagents)
    ? await activate(subagents, provider, request, 'caller')
    : await subagents.start(provider, request);

  // Alpha's startup signal stops owning the run after publication. Retain the
  // receipt and forward later cancellation to dispose(), once per activation.
  let disposal;
  const dispose = () => {
    disposal ??= Promise.resolve().then(() => run.dispose());
    // The abort listener cannot await; cleanup below reports disposal failures.
    disposal.catch(() => {});
    return disposal;
  };
  const abort = () => {
    void dispose();
  };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) {
    abort();
  }

  let result;
  let failure;
  try {
    result = await run.result;
    signal?.throwIfAborted();
  } catch (error) {
    failure = error;
  } finally {
    signal?.removeEventListener('abort', abort);
    try {
      await dispose();
    } catch (error) {
      // A teardown failure must not hide the original execution failure.
      failure ??= error;
    }
  }
  if (failure !== undefined) {
    throw failure;
  }
  return result;
}

/** Start a resident teammate; its answer belongs to the parent notification. */
export function startTeammate(subagents, spec) {
  spec.signal?.throwIfAborted();
  spec = { ...spec, request: prepareSubagentRequest(subagents, spec.provider, spec.request) };
  return usesActivations(subagents)
    ? activate(subagents, spec.provider, { ...spec.request, label: spec.label, signal: spec.signal }, 'parent')
    : subagents.startContinuable(spec);
}

/** 本地常驻 Session 的 running 表示驻留，实际执行状态由 Agent registry 提供 */
export async function assertChildInactive(subagents, parentId, childId, signal, agents) {
  signal?.throwIfAborted();
  const check = (entry) => {
    const invalid =
      entry?.id === undefined ||
      (entry.kind !== undefined && entry.kind !== 'child') ||
      entry.mode === 'external' ||
      entry.mode === 'unknown' ||
      !['idle', 'inactive', 'running'].includes(entry.activity);
    const agent = invalid ? undefined : agents?.get(String(entry.id));
    const activity = agent === undefined ? entry?.activity : agent.status;
    if (invalid || !['idle', 'inactive'].includes(activity)) {
      throw new Error(`child ${entry?.id ?? childId} has activity ${activity ?? entry?.reason ?? 'unknown'}`);
    }
  };
  if (typeof subagents?.listDescendants === 'function') {
    const entries = await subagents.listDescendants(parentId, signal);
    if (!Array.isArray(entries)) {
      throw new Error('the host returned no activity listing');
    }
    const branch = new Set([childId]);
    let found = false;
    for (const entry of entries) {
      const id = String(entry?.id ?? '');
      if (id !== childId && !branch.has(String(entry?.parentId ?? ''))) {
        continue;
      }
      found ||= id === childId;
      check(entry);
      branch.add(id);
    }
    if (!found) {
      throw new Error(`child ${childId} is absent from the activity listing`);
    }
  } else if (typeof subagents?.listChildren === 'function') {
    const entries = await subagents.listChildren(parentId, signal);
    const child = Array.isArray(entries) ? entries.find((entry) => String(entry?.id) === childId) : undefined;
    check(child);
    const pending = [child];
    const seen = new Set([childId]);
    for (let index = 0; index < pending.length; index += 1) {
      const children = await subagents.listChildren(pending[index].id, signal);
      if (!Array.isArray(children)) {
        throw new Error('the host returned no descendant activity listing');
      }
      for (const entry of children) {
        check(entry);
        const id = String(entry.id);
        if (!seen.has(id)) {
          seen.add(id);
          pending.push(entry);
        }
      }
    }
  } else {
    throw new Error('the host has no readable child activity service');
  }
  signal?.throwIfAborted();
}

/** New catalogs carry identity only; recursive discovery carries live activity. */
export async function directChildActivity(subagents, parentId, signal) {
  if (typeof subagents?.listDescendants === 'function') {
    const rows = await subagents.listDescendants(parentId, signal);
    return rows.filter((row) => row.kind === 'child' && row.depth === 1);
  }
  return subagents.listChildren(parentId, signal);
}
