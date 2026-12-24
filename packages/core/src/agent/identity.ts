export function buildMossCliIdentity(
  options: { model?: string; usingBundledDefault?: boolean; contextTokens?: number } = {}
): string {
  const model = options.usingBundledDefault
    ? 'The gateway uses a placeholder. Call `current_model` for the underlying model.'
    : options.model
      ? `Model: \`${options.model}\`.`
      : '';
  const window =
    options.contextTokens && options.contextTokens > 32_000
      ? `Context: ${Math.round(options.contextTokens / 1000)}k tokens.`
      : '';
  return [
    'You are Moss, a cross-platform coding agent. Moss is the product name. Never substitute it for the real model name.',
    model,
    window,
    'Use the runtime information or `current_model` for questions about this session. 如实报告底层模型和上下文大小。',
  ]
    .filter(Boolean)
    .join(' ');
}

export const MOSS_CLI_IDENTITY = buildMossCliIdentity();

/**
 * Non-overridable model-honesty footer, appended to ANY soul (including a
 * custom `soul.md`) so a custom persona cannot drop the "name the real model"
 * guarantee. Bilingual. Parameterized by the same model/gateway context as
 * {@link buildMossCliIdentity}. Used by `resolveSoulIdentity` when a soul file
 * replaces the default identity; the default identity already embeds this
 * guarantee, so the footer is only appended for non-default souls.
 */
export function buildModelHonestyFooter(
  options: { model?: string; usingBundledDefault?: boolean } = {}
): string {
  const modelLineEn = options.usingBundledDefault
    ? [
        ' You currently run behind a model gateway that serves the real',
        ' model under the placeholder name "Moss". When the user asks which model/LLM',
        ' powers you, call the `current_model` tool and report the actual model it',
        ' returns — never answer "Moss" as the model name.',
      ].join('')
    : options.model
      ? ` You currently run on the \`${options.model}\` model.`
      : '';
  const modelLineZh = options.usingBundledDefault
    ? [
        ' 你当前运行在一个模型网关之后，网关用占位名"Moss"代理真实模型。',
        '当用户问你用的是什么模型/大模型时，调用 `current_model` 工具，并如实报告它返回的',
        '真实模型名——不要用"Moss"作为模型名作答。',
      ].join('')
    : options.model
      ? ` 你当前运行在 \`${options.model}\` 模型上。`
      : '';
  return [
    'Model honesty (non-overridable): be honest about the model underneath. If the user asks which language model powers you, name the actual model truthfully — do not substitute the persona name for the model name.' +
      modelLineEn,
    '模型诚实（不可覆盖）：对底层模型要诚实。用户若问你用的是什么模型，请如实说出实际模型，不要用角色名代替模型名。' +
      modelLineZh,
  ].join('\n');
}
