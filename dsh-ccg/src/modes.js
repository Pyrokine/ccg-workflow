/** Main-session execution policy and optional, explicitly selected role sequences. */

/**
 * The phase a mode spends, named by the role that serves it.
 *
 * Three of the four are sequences: one specialist at a time, each handing to
 * the next. Team is not — it has no fixed roster because its shape comes from
 * how the work splits, which only the request can say.
 */
const MODE_PLANS = {
  direct: { roles: [], label: 'Direct' },
  standard: { roles: ['architect', 'builder', 'reviewer'], label: 'Standard' },
  deep: {
    roles: ['analyzer', 'architect', 'builder', 'tester', 'reviewer'],
    label: 'Deep',
  },
  team: { roles: [], label: 'Team', team: true },
};

/** Mode order shown to the model: the three sequences cheapest first, then the team. */
export const MODE_NAMES = ['direct', 'standard', 'deep', 'team'];

const MODE_WHEN = {
  direct: 'the default for analysis, implementation and review in the main session',
  standard: 'an ordinary feature, a bug with a known cause, a contained refactor',
  deep: 'a design with real alternatives, an unclear bug, a migration, anything you would ' + 'hate to get wrong',
  team: 'independent responsibilities that benefit from colleagues retaining their context across assignments',
};

const MODE_KEEPS = {
  direct: 'You do the work yourself. No delegation, no waiting.',
  standard: 'One specialist per phase, each on its own model.',
  deep: 'Every phase gets its specialist, and the quality gates run before the review.',
  team:
    'Several specialists at once, each holding its own files and its own context, reporting ' +
    'back as they finish while you integrate.',
};

/**
 * What Deep additionally buys where panels exist.
 *
 * Said only when a role in the plan really holds several models: with none
 * configured, "answers with all of its models at once" describes a deployment
 * this is not.
 */
const DEEP_PANEL_NOTE =
  'Roles holding several models answer with all of them at once, so where ' + 'they disagree is the finding.';

/**
 * Cost one mode against the roles that are actually mounted.
 *
 * @param resolved - output of `resolveRoles`.
 * @param mode - a key of {@link MODE_PLANS}.
 * @returns `{ mode, label, when, keeps, steps, delegations, modelCalls }` where
 * a step names its role's tool and the models that role will really use.
 */
export function costMode(resolved, mode) {
  const byRole = Object.fromEntries(resolved.map((entry) => [entry.role, entry]));
  const plan = MODE_PLANS[mode];

  const steps = [];
  let modelCalls = 0;
  for (const role of plan.roles) {
    const entry = byRole[role];
    // A role switched off in this deployment is skipped rather than promised.
    if (entry === undefined) {
      continue;
    }
    const models =
      entry.members.length === 0
        ? ['deployment default']
        : entry.members.map((member) => `${member.provider} / ${member.model}`);
    modelCalls += Math.max(1, entry.members.length);
    steps.push({ role, tool: entry.toolName, models });
  }

  // Whether this mode's own steps really put several models on one brief.
  const panelled = steps.some((step) => step.models.length >= 2);

  return {
    mode,
    label: plan.label,
    when: MODE_WHEN[mode],
    keeps: mode === 'deep' && panelled ? `${MODE_KEEPS.deep} ${DEEP_PANEL_NOTE}` : MODE_KEEPS[mode],
    steps,
    delegations: steps.length,
    modelCalls,
    panelled,
    ...(plan.team === true ? { team: true } : {}),
  };
}

/**
 * The whole menu, cheapest first.
 *
 * @param resolved - output of `resolveRoles`.
 * @param {{team?: boolean}} options - `{ team }`; drop the team mode where nothing can be hired.
 * @returns one costed mode per offered entry in {@link MODE_NAMES}.
 */
export function buildModeMenu(resolved, options = {}) {
  const names = options.team === false ? MODE_NAMES.filter((mode) => mode !== 'team') : MODE_NAMES;
  return names.map((mode) => costMode(resolved, mode));
}

/**
 * Render the triage convention for the system prompt.
 *
 * Ordinary work stays with the main session. The costed sequences remain
 * available when the user explicitly chooses one.
 *
 * @param resolved - output of `resolveRoles`.
 * @param {{team?: boolean, teamTool?: string}} options - `{ team, teamTool }`; the team gear is offered only where
 * hiring is actually mounted.
 * @returns the system-prompt section text, or '' when nothing is mounted.
 */
export function renderTriagePrompt(resolved, options = {}) {
  if (resolved.length === 0) {
    return '';
  }
  const teamTool = options.teamTool ?? 'ccg_team';
  const menu = buildModeMenu(resolved, options).filter(
    (entry) => entry.mode === 'direct' || entry.team === true || entry.steps.length > 0
  );
  // Direct plus one real gear is the least that makes a choice worth stating.
  if (menu.filter((entry) => entry.mode !== 'direct').length === 0) {
    return '';
  }

  const lines = [
    'CCG execution policy: analysis, implementation and review stay in the main session by default.',
    'Delegate an independent responsibility when parallel progress, an unanchored review, or',
    'isolating substantial investigation material improves the complete result. File count alone',
    'does not require a team. Keep short lookups and tightly dependent work in the main session.',
    'Carry the final goal, active constraints, authorization and acceptance criteria into every brief',
    'and recovery. Verify returned claims against the requested deliverable before using them.',
    '',
    'Optional modes below apply when the user explicitly selects one. Their sequences and costs',
    'describe the mounted tools; they are not a required pipeline for ordinary work.',
    '',
  ];

  for (const entry of menu) {
    lines.push(`**${entry.label}** — ${entry.when}`);
    lines.push(`  ${entry.keeps}`);
    for (const step of entry.steps) {
      lines.push(`  ${step.tool} → ${step.models.join(' + ')}`);
    }
    if (entry.team === true) {
      lines.push(
        `  ${teamTool} → one teammate per independent responsibility, on that role's own model.`,
        '  Cost grows with teammate assignments and retained context; tool counts do not predict',
        '  token usage or autonomous model turns. Choose the roster from the work and keep any',
        '  resource limits the user explicitly set.'
      );
    } else if (entry.steps.length > 0) {
      lines.push(
        `  Cost: ${entry.delegations} delegation${entry.delegations === 1 ? '' : 's'}, ` +
          `${entry.modelCalls} model call${entry.modelCalls === 1 ? '' : 's'}.`
      );
    }
    lines.push('');
  }

  lines.push(
    'Rules:',
    '- Continue authorized work without routine approval prompts. Ask only for missing user-only',
    '  information, new authority or an unapproved irreversible action; pause the dependent part',
    '  and continue independent authorized work.',
    '- Preserve explicit user choices of mode, models, resource limits, stopping and retry rules.',
    '  CCG adds no default token, time, concurrency or delegation-depth limit; host limits apply.',
    '- Choose tools and phases from the current goal and evidence. A delegated result or a phase',
    '  ending does not complete the whole task. Keep missing and failed checks visible.',
    ...(menu.some((entry) => entry.team === true)
      ? ['- Deep requests a specialist sequence; Team requests persistent parallel colleagues.']
      : []),
    '- In an explicitly selected sequence, preserve its requested coverage. Update technical steps',
    '  when evidence changes while keeping the user goal and acceptance criteria intact.'
  );
  return lines.join('\n');
}
