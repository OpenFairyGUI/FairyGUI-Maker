export type AgentToolStepLike = {
  id: string
  toolName: string
  label: string
  status: "running" | "done" | "error" | "awaiting_approval"
  inputSummary: string
  outputSummary?: string
  screenshotDataUrl?: string
  approvalRequestId?: string
  targetComponent?: { packageId: string; componentId: string; mode?: "viewer" | "player"; artifactId?: string }
}

export type ChatMessageSegment =
  | { kind: "text"; text: string }
  | { kind: "step"; stepId: string }

export type ChatDisplayBlock<TStep extends AgentToolStepLike = AgentToolStepLike> =
  | { kind: "text"; key: string; text: string }
  | { kind: "steps"; key: string; steps: TStep[] }

function joinFlatText(existing: string, delta: string, startsNewSegment: boolean): string {
  if (!existing) return delta
  if (startsNewSegment && !existing.endsWith("\n") && !delta.startsWith("\n")) {
    return `${existing}\n\n${delta}`
  }
  return `${existing}${delta}`
}

/**
 * Mutates an assistant message in-place on the server to append a streaming text delta
 * while preserving chronological segmentation relative to interleaved tool steps.
 */
export function appendAssistantTextDelta(
  message: { text: string; segments?: ChatMessageSegment[] },
  delta: string,
): void {
  if (!delta) return
  if (!message.segments) message.segments = []
  const last = message.segments.at(-1)
  if (last && last.kind === "text") {
    last.text += delta
    message.text += delta
    return
  }
  const startsAfterOtherSegment = message.segments.length > 0
  message.segments.push({ kind: "text", text: delta })
  message.text = joinFlatText(message.text, delta, startsAfterOtherSegment)
}

/**
 * Mutates an assistant message in-place on the server to insert a new tool step in chronological order
 * or update an existing tool step in place without shifting its position in `segments`.
 */
export function upsertAssistantToolStep<TStep extends AgentToolStepLike>(
  message: { steps?: TStep[]; segments?: ChatMessageSegment[] },
  step: TStep,
): TStep {
  if (!message.steps) message.steps = []
  if (!message.segments) message.segments = []
  const idx = message.steps.findIndex((item) => item.id === step.id)
  if (idx === -1) {
    message.steps.push(step)
    message.segments.push({ kind: "step", stepId: step.id })
    return step
  }
  message.steps[idx] = step
  if (!message.segments.some((seg) => seg.kind === "step" && seg.stepId === step.id)) {
    message.segments.push({ kind: "step", stepId: step.id })
  }
  return step
}

/**
 * Immutable reducer for React live streaming state when a `text-delta` arrives.
 */
export function applyStreamingTextDelta<TMessage extends { text: string; segments?: ChatMessageSegment[] }>(
  message: TMessage,
  delta: string,
): TMessage {
  if (!delta) return message
  const prevSegments = message.segments ?? []
  const last = prevSegments.at(-1)
  if (last && last.kind === "text") {
    const nextSegments = prevSegments.slice(0, -1)
    nextSegments.push({ kind: "text", text: last.text + delta })
    return {
      ...message,
      text: message.text + delta,
      segments: nextSegments,
    }
  }
  const startsAfterOtherSegment = prevSegments.length > 0
  return {
    ...message,
    text: joinFlatText(message.text, delta, startsAfterOtherSegment),
    segments: [...prevSegments, { kind: "text", text: delta }],
  }
}

/**
 * Immutable reducer for React live streaming state when a `step-update` arrives.
 */
export function applyStreamingStepUpdate<
  TStep extends AgentToolStepLike,
  TMessage extends { steps?: TStep[]; segments?: ChatMessageSegment[] },
>(message: TMessage, step: TStep): TMessage {
  const prevSteps = message.steps ?? []
  const prevSegments = message.segments ?? []
  const idx = prevSteps.findIndex((item) => item.id === step.id)
  if (idx === -1) {
    return {
      ...message,
      steps: [...prevSteps, step],
      segments: [...prevSegments, { kind: "step", stepId: step.id }],
    }
  }
  const nextSteps = [...prevSteps]
  nextSteps[idx] = step
  const hasSegment = prevSegments.some((seg) => seg.kind === "step" && seg.stepId === step.id)
  return {
    ...message,
    steps: nextSteps,
    segments: hasSegment ? prevSegments : [...prevSegments, { kind: "step", stepId: step.id }],
  }
}

/**
 * Converts a ChatMessage (either modern segmented or legacy flat text+steps) into
 * ordered visual blocks where consecutive tool steps form compact step groups
 * interleaved with text output segments in exact execution order.
 */
export function buildChatDisplayBlocks<TStep extends AgentToolStepLike>(
  message: { text: string; steps?: TStep[]; segments?: ChatMessageSegment[] },
): ChatDisplayBlock<TStep>[] {
  const steps = message.steps ?? []
  const segments = message.segments

  if (!segments || segments.length === 0) {
    const legacy: ChatDisplayBlock<TStep>[] = []
    if (steps.length > 0) {
      legacy.push({ kind: "steps", key: "legacy-steps", steps })
    }
    if (message.text.trim()) {
      legacy.push({ kind: "text", key: "legacy-text", text: message.text })
    }
    return legacy
  }

  const stepById = new Map(steps.map((step) => [step.id, step]))
  const usedStepIds = new Set<string>()
  const blocks: ChatDisplayBlock<TStep>[] = []

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    if (seg.kind === "text") {
      if (!seg.text.trim()) continue
      const prev = blocks.at(-1)
      if (prev && prev.kind === "text") {
        prev.text = joinFlatText(prev.text, seg.text, true)
      } else {
        blocks.push({ kind: "text", key: `text-${i}`, text: seg.text })
      }
      continue
    }
    const step = stepById.get(seg.stepId)
    if (!step || usedStepIds.has(step.id)) continue
    usedStepIds.add(step.id)
    const prev = blocks.at(-1)
    if (prev && prev.kind === "steps") {
      prev.steps.push(step)
    } else {
      blocks.push({ kind: "steps", key: `steps-${step.id}`, steps: [step] })
    }
  }

  // Defensive fallback: surface any step not referenced in segments.
  const remainingSteps = steps.filter((step) => !usedStepIds.has(step.id))
  if (remainingSteps.length > 0) {
    const prev = blocks.at(-1)
    if (prev && prev.kind === "steps") {
      prev.steps.push(...remainingSteps)
    } else {
      blocks.push({ kind: "steps", key: `steps-tail-${remainingSteps[0]!.id}`, steps: remainingSteps })
    }
  }

  // If segments had only steps (or empty whitespace text) while message.text has fallback content.
  if (!blocks.some((block) => block.kind === "text") && message.text.trim()) {
    blocks.push({ kind: "text", key: "fallback-text", text: message.text })
  }

  return blocks
}
