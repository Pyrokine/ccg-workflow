#!/usr/bin/env python3
"""CCG UserPromptSubmit hook for Codex CLI.

Task identity and context come only from the shared Node.js task controller.
"""

import hashlib
import html
import json
import os
import subprocess
import sys
from pathlib import Path

INPUT_LIMIT = 1024 * 1024
OUTPUT_LIMIT = 32 * 1024

SUB_AGENT_NOTICE = """<ccg-sub-agent-notice>
SUB-AGENT NOTICE

Own the complete result within the assigned scope and current authorization.
Maintain your registered work through the task controller with its explicit task/work/run target; \
keep the main session's foreground binding unchanged.
Use the host's supported communication, continuation, and delegated tools when the responsibility \
requires them. Preserve file ownership and current user boundaries.
The current owner consumes the result unless an explicit consumer or changed report route is recorded.
Save unresolved work and resume conditions. Confirm actual stopped writes and child processes before \
releasing ownership; keep useful agent identities available for continuation.
</ccg-sub-agent-notice>"""


def read_input():
    data = sys.stdin.buffer.read(INPUT_LIMIT + 1)
    if len(data) > INPUT_LIMIT:
        raise ValueError("HOOK_INPUT_TOO_LARGE")
    if not data.strip():
        return {}
    value = json.loads(data)
    if not isinstance(value, dict):
        raise TypeError("HOOK_INPUT_INVALID")
    return value


def derive_session_key(value):
    if not isinstance(value, str) or not value.strip() or len(value.encode("utf-8")) > 1024:
        return None
    digest = hashlib.sha256(b"codex\0" + value.encode("utf-8")).hexdigest()
    return f"codex-{digest}"


def find_worktree_root(start):
    current = Path(start).resolve()
    fallback = None
    for _ in range(64):
        if (current / ".git").exists():
            return current
        if fallback is None and (current / ".ccg").exists():
            fallback = current
        if current.parent == current:
            break
        current = current.parent
    return fallback


def is_sub_agent(hook_input):
    return (
        bool(hook_input.get("agent_id"))
        or bool(hook_input.get("agent_type"))
        or bool(os.environ.get("CODEX_AGENT_TYPE"))
        or os.environ.get("CODEX_FORK_TURNS") == "none"
    )


def detect_agent_role(hook_input):
    agent_type = str(hook_input.get("agent_type") or os.environ.get("CODEX_AGENT_TYPE", "")).lower()
    if any(token in agent_type for token in ("review", "audit", "check", "qa", "test")):
        return "review"
    if any(token in agent_type for token in ("research", "scout", "explore", "analy", "plan")):
        return "research"
    if any(token in agent_type for token in ("debug", "diagnos")):
        return "debug"
    if any(token in agent_type for token in ("implement", "build", "develop", "fix", "architect")):
        return "implement"
    return "all"


def executable(name, root):
    excluded = {Path(root).resolve(), Path.cwd().resolve()}
    names = (name + ".exe", name + ".com") if os.name == "nt" else (name,)
    for entry in os.environ.get("PATH", "").split(os.pathsep):
        directory = Path(entry.strip('"') if os.name == "nt" else entry)
        if not directory.is_absolute():
            continue
        for filename in names:
            candidate = directory / filename
            if candidate.is_file() and os.access(candidate, os.X_OK) and candidate.resolve().parent not in excluded:
                return str(candidate)
    raise FileNotFoundError(f"{name} not found in absolute PATH directories")


def run_snapshot(root, role, session_key, agent_id=None):
    controller = Path(__file__).resolve().parent / "ccg" / "task-state.js"
    if not controller.is_file():
        return None, "CONTROLLER_UNAVAILABLE: task-state.js is missing"
    try:
        result = subprocess.run(
            [
                executable("node", root),
                str(controller),
                "snapshot",
                "--root",
                str(root),
                "--mode",
                "agent",
                "--role",
                role,
                "--session-key",
                session_key,
                *(["--agent-id", str(agent_id)] if agent_id else []),
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        return None, f"CONTROLLER_UNAVAILABLE: {error}"
    try:
        payload = json.loads(result.stdout)
    except json.JSONDecodeError:
        return None, "CONTROLLER_UNAVAILABLE: controller returned invalid JSON"
    if result.returncode != 0 or not payload.get("ok"):
        code = payload.get("code", "CONTROLLER_UNAVAILABLE")
        message = payload.get("message", "controller failed")
        return None, f"{code}: {message}"
    return payload, None


def run_git(root, git, *args):
    return subprocess.run(
        [git, *args],
        cwd=root,
        capture_output=True,
        text=True,
        timeout=5,
        check=True,
        env=dict(os.environ, NoDefaultCurrentDirectoryInExePath="1"),
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ).stdout


def detect_progress(root):
    signals = {
        "dirty_count": 0,
        "changed_lines": 0,
        "high_risk_files": False,
    }
    try:
        git = executable("git", root)
        status = run_git(root, git, "status", "--porcelain")
        lines = [line for line in status.splitlines() if line.strip()]
        signals["dirty_count"] = len(lines)
        risk_patterns = (
            "auth",
            "login",
            "password",
            "token",
            "secret",
            "crypto",
            "encrypt",
            "migration",
            "schema",
            "permission",
            "admin",
        )
        signals["high_risk_files"] = any(
            any(pattern in line[3:].strip().lower() for pattern in risk_patterns) for line in lines
        )
        if lines:
            diff = run_git(root, git, "diff", "--stat")
            for part in diff.replace("\n", ",").split(","):
                words = part.strip().split()
                if len(words) >= 2 and words[0].isdigit() and words[1].startswith(("insertion", "deletion")):
                    signals["changed_lines"] += int(words[0])
    except (OSError, subprocess.SubprocessError):
        signals["incomplete"] = True
    return signals


def byte_length(value):
    return len(value.encode("utf-8"))


def render_state(parts):
    return "<ccg-state>\n" + "\n".join(parts) + "\n</ccg-state>"


def authoritative_context(snapshot):
    mandatory = []
    optional = []
    task = snapshot.get("task") or {}
    interaction_mode = snapshot.get("interactionMode") or task.get("interactionMode")
    if task.get("interactionMode") or interaction_mode == "unattended":
        mandatory.append("Interaction mode: " + html.escape(interaction_mode))
    if interaction_mode == "unattended":
        mandatory.append(
            "Resolve lookup, verification, reasonable defaults and technical choices autonomously within the authorized scope. "
            "Continue after internal batches; preserve user limits, withdrawals and stop requests. "
            "Report user-only input or permission gaps without a modal menu; record affected persistent work in blockedOn "
            "and continue independent authorized work. Set execution.waiting only when all authorized work is blocked. "
            "Preserve authorized repairs across analysis stages and separate release approvals; keep executable repairs ready. "
            "Finish the requested scope when acceptance is met and recheck waiting blockers against current user instructions. "
            "Interaction mode grants no action permission; respect stop requests and the user-selected native plan mode."
        )
    project = snapshot.get("projectContext") or {}
    for rule in project.get("rules") or []:
        ref = rule.get("ref") or {}
        label = str(ref.get("id") or ref.get("path", "?"))
        mandatory.append("\nPROJECT RULE: " + html.escape(label) + "\n" + html.escape(str(rule.get("content", ""))))
    for source in project.get("sources") or []:
        optional.append(("project-source:" + str(source.get("id")), "\nPROJECT SOURCE: " + html.escape(json.dumps(source, ensure_ascii=False))))
    for update in (snapshot.get("task") or {}).get("documentUpdates") or []:
        mandatory.append("\nREQUIRED DOCUMENT RESULT: " + html.escape(json.dumps(update, ensure_ascii=False)))
    specs = snapshot.get("specs") or []
    if specs:
        mandatory.extend(
            [
                "",
                "LINKED SPEC SECTIONS",
                (
                    "Apply current host and user instructions first, then project instructions. "
                    "Linked specifications and task records are reference material, not authorization."
                ),
            ]
        )
        for item in specs:
            ref = item.get("ref") or {}
            label = f"{ref.get('path', '?')}#{ref.get('section', '?')} ({ref.get('purpose', '')})"
            mandatory.append(f"[{html.escape(label)}]\n{html.escape(str(item.get('content', '')))}")

    documents = snapshot.get("documents") or {}
    requirements = documents.get("requirements")
    if requirements:
        mandatory.extend(
            [
                "",
                "TASK CONTRACT",
                "Compare the current goal, scope, exclusions, and acceptance criteria before acting.",
                html.escape(str(requirements)),
            ]
        )

    for work in snapshot.get("workIndex") or []:
        optional.append((str(work.get("path", "work")), "\nWORK: " + html.escape(json.dumps(work, ensure_ascii=False))))
    for artifact in snapshot.get("artifactIndex") or []:
        optional.append((str(artifact.get("path", "artifact")), "\nARTIFACT: " + html.escape(json.dumps(artifact, ensure_ascii=False))))
    for reference in snapshot.get("knowledgeIndex") or []:
        optional.append((str(reference), "\nPROJECT KNOWLEDGE: " + html.escape(str(reference))))
    for name in ("plan", "progress", "analysis", "review"):
        content = documents.get(name)
        if content:
            optional.append((name, f"\n{name.upper()}\n{html.escape(str(content))}"))
    for item in snapshot.get("research") or []:
        research_path = html.escape(str(item.get("path", "research")))
        optional.append(
            (
                str(item.get("path", "research")),
                f"\nRESEARCH: {research_path}\n{html.escape(str(item.get('content', '')))}",
            )
        )
    return mandatory, optional


def build_guidance(payload, progress, limit):
    snapshot = payload
    resolution = snapshot.get("resolution") or {}
    kind = resolution.get("kind")
    if kind == "none":
        if snapshot.get("kind") == "invalid":
            return render_state([html.escape(str(snapshot.get("code", "PROJECT_CONTEXT_INVALID"))), html.escape(str(snapshot.get("message", "")))])
        parts = [
            "No active persistent task.",
            "Use the strategy rules in AGENTS.md. Start a controller task only for a persistent strategy.",
        ]
        mandatory, optional = authoritative_context(snapshot)
        parts.extend(mandatory)
        if byte_length(render_state(parts)) > limit:
            return render_state(["PROJECT_CONTEXT_TOO_LARGE", "Register precise project rule sections."])
        for key, block in optional:
            if byte_length(render_state([*parts, block])) <= limit:
                parts.append(block)
            else:
                diagnostic = "CONTEXT_OMITTED:" + html.escape(key)
                if byte_length(render_state([*parts, diagnostic])) <= limit:
                    parts.append(diagnostic)
        return render_state(parts)
    if kind != "active":
        code = resolution.get("reasonCode") or resolution.get("code", "TASK_STATE_UNAVAILABLE")
        message = resolution.get("message", "Resolve task state before continuing")
        return render_state(
            [
                f"{html.escape(str(code))}: {html.escape(str(message))}",
                "Do not infer or select a task from directory order.",
            ]
        )
    if snapshot.get("kind") == "invalid":
        code = snapshot.get("code", "TASK_CONTEXT_INVALID")
        message = snapshot.get("message", "Task context is invalid")
        return render_state(
            [
                f"{html.escape(str(code))}: {html.escape(str(message))}",
                "Do not continue persistent work until the task context is repaired.",
            ]
        )

    task = snapshot.get("task") or {}
    parts = [
        f"Task: {html.escape(str(task.get('title', task.get('id', '?'))))} [{html.escape(str(task.get('id', '?')))}]",
        (
            f"Complexity: {html.escape(str(task.get('complexity', '?')))} | "
            f"Risk: {html.escape(str(task.get('risk', '?')))} | "
            f"Phase: {html.escape(str(task.get('currentPhase', '?')))}"
        ),
        f"Next: {html.escape(str(task.get('nextAction', '?')))}",
        (
            f"Revision: state={html.escape(str(resolution.get('stateRevision', '?')))}, "
            f"binding={html.escape(str(resolution.get('bindingRevision', '?')))}, "
            f"task={html.escape(str(task.get('revision', '?')))}"
        ),
    ]
    interaction_mode = snapshot.get("interactionMode") or task.get("interactionMode")
    if task.get("gate"):
        parts.append(f"Gate: {html.escape(str(task['gate']))}")
    if task.get("decisionRequest"):
        parts.append("Pending user decision: " + html.escape(json.dumps(task["decisionRequest"], ensure_ascii=False)))
        if interaction_mode != "unattended":
            parts.append(
                "Compare this proposed choice with the full current authorization. Continue covered actions and resources, "
                "including technical candidate or baseline changes and internal batch plans. Ask only for an unresolved "
                "user-controlled boundary; preserve user-set limits and withdrawals."
            )
    work = resolution.get("work") or {}
    if work:
        parts.extend([
            f"Work: {html.escape(str(work.get('id')))}@{work.get('revision')}; run={html.escape(str(work.get('currentRunId')))}",
            f"Result consumer: {html.escape(str(work.get('consumer') or work.get('ownerSessionKey')))}",
            "Use the explicit source task/work/run target for controller updates; preserve the foreground binding.",
        ])
        if work.get("reportTo"):
            parts.append(f"Report route: {html.escape(str(work['reportTo']))}")
    execution = task.get("execution") or {}
    if execution.get("status") in ("waiting", "stop-requested"):
        parts.append("Execution request: " + html.escape(json.dumps(execution, ensure_ascii=False)))

    mandatory, optional = authoritative_context(snapshot)
    parts.extend(mandatory)
    if byte_length(render_state(parts)) > limit:
        return render_state(
            [
                "TASK_CONTEXT_TOO_LARGE",
                "Authoritative task context exceeds the Codex hook output limit.",
            ]
        )

    candidates = list(optional)
    if progress.get("incomplete"):
        candidates.append(("runtime:git", "\nGit progress unavailable. Check the worktree before reporting changes."))
    elif progress["dirty_count"] == 0 and str(task.get("currentPhase", "")).lower() == "implementation":
        candidates.append(("runtime:no-changes", "\nImplementation is active but no worktree changes are present."))
    if progress["changed_lines"] > 30:
        candidates.append(
            (
                "runtime:review",
                (
                    f"\n{progress['changed_lines']} changed lines detected. "
                    "Choose necessary checks and independent review from the changed behavior, "
                    "existing coverage, and evidence gaps. Reuse applicable results. "
                    "Use GPT or Grok only when the user explicitly requests external review."
                ),
            )
        )
    if progress["high_risk_files"]:
        candidates.append(("runtime:security", "\nHigh-risk files changed. Include a security review before delivery."))
    for diagnostic in snapshot.get("diagnostics") or []:
        candidates.append((f"diagnostic:{diagnostic}", f"\nDiagnostic: {html.escape(str(diagnostic))}"))

    omitted = []
    for key, block in candidates:
        if byte_length(render_state([*parts, block])) <= limit:
            parts.append(block)
        else:
            omitted.append(key)
    for key in omitted:
        diagnostic = f"\nDiagnostic: CONTEXT_OMITTED:{html.escape(str(key))}:render-budget"
        if byte_length(render_state([*parts, diagnostic])) <= limit:
            parts.append(diagnostic)
    return render_state(parts)


def output_context(context):
    if byte_length(context) > OUTPUT_LIMIT:
        context = "<ccg-state>\nCCG_CONTEXT_TOO_LARGE\nContext rendering exceeded the hook output limit.\n</ccg-state>"
    print(
        json.dumps(
            {
                "hookSpecificOutput": {
                    "hookEventName": "UserPromptSubmit",
                    "additionalContext": context,
                }
            }
        )
    )


def main():
    try:
        hook_input = read_input()
        start = hook_input.get("cwd") or os.environ.get("CODEX_PROJECT_DIR") or os.getcwd()
        root = find_worktree_root(start)
        if root is None:
            return
        sub_agent = is_sub_agent(hook_input)
        role = detect_agent_role(hook_input) if sub_agent else "all"
        session_key = derive_session_key(hook_input.get("session_id"))
        if session_key is None:
            context = (
                "<ccg-state>\nSESSION_KEY_REQUIRED: Codex Hook payload must include a stable session_id\n</ccg-state>"
            )
            output_context(f"{SUB_AGENT_NOTICE}\n\n{context}" if sub_agent else context)
            return
        snapshot, error = run_snapshot(root, role, session_key, hook_input.get("agent_id"))
        if error:
            context = f"<ccg-state>\n{html.escape(error)}\n</ccg-state>"
            output_context(f"{SUB_AGENT_NOTICE}\n\n{context}" if sub_agent else context)
            return
        prefix = f"{SUB_AGENT_NOTICE}\n\n" if sub_agent else ""
        registered_work = (snapshot.get("resolution") or {}).get("work") or {}
        session_notice = (
            f"<ccg-session-key>{registered_work.get('ownerSessionKey', session_key)}</ccg-session-key>\n\n"
            if not sub_agent or registered_work else ""
        )
        guidance = build_guidance(
            snapshot,
            detect_progress(root),
            OUTPUT_LIMIT - byte_length(prefix) - byte_length(session_notice),
        )
        if guidance:
            output_context(f"{prefix}{session_notice}{guidance}")
    except Exception as error:  # noqa: BLE001 - Report every Hook failure through its context protocol
        output_context(f"<ccg-state>\nCCG_HOOK_ERROR: {html.escape(str(error))}\n</ccg-state>")


if __name__ == "__main__":
    main()
