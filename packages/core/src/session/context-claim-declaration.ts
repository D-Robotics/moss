import type { ContextClaimDraft } from '@rdk-moss/contracts/versioned-context.js';
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';

/** A rejected model citation, distinct from a concurrent context change or storage failure. */
export class ContextClaimRejection extends MossError {
  constructor(
    readonly reason:
      | 'missing_source'
      | 'invalidated_source'
      | 'inactive_dependency'
      | 'invalid_draft',
    readonly ids: string[]
  ) {
    super({
      code: ErrorCode.EXECUTION_REVISION_CONFLICT,
      message:
        reason === 'invalid_draft'
          ? 'A context claim requires bounded text and original sources'
          : 'Claim refers to a missing or invalidated source',
      source: 'runtime',
      recoverable: true,
    });
    this.name = 'ContextClaimRejection';
  }
}

export const CONTEXT_CLAIMS_TOOL = 'context_claims';

export const claimDraftSchema = {
  type: 'object',
  properties: {
    text: { type: 'string' },
    sourceIds: { type: 'array', items: { type: 'string' } },
    dependsOn: { type: 'array', items: { type: 'string' } },
  },
  required: ['text', 'sourceIds', 'dependsOn'],
  additionalProperties: false,
};

export function parseClaimDrafts(input: unknown): ContextClaimDraft[] {
  if (!Array.isArray(input) || input.length > 16)
    throw new ContextClaimRejection('invalid_draft', []);
  return input.map((value: unknown) => {
    if (!value || typeof value !== 'object') throw new ContextClaimRejection('invalid_draft', []);
    const { text, sourceIds, dependsOn } = value as Partial<ContextClaimDraft>;
    const validIds = (ids: unknown): ids is string[] =>
      Array.isArray(ids) &&
      ids.length <= 16 &&
      ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 240);
    if (
      typeof text !== 'string' ||
      !text.trim() ||
      text.length > 1600 ||
      !validIds(sourceIds) ||
      !sourceIds.length ||
      !validIds(dependsOn)
    ) {
      throw new ContextClaimRejection('invalid_draft', []);
    }
    return { text, sourceIds: [...new Set(sourceIds)], dependsOn: [...new Set(dependsOn)] };
  });
}
