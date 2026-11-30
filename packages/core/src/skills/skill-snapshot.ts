/**
 * One discovery pass for skills, shared by every surface that reports or
 * renders them.
 *
 * Before this module each surface called `loadSkillCatalog` with its own
 * directory list: `/context` spelled a third list (`<workspace>/.config/skills`
 * instead of `<configDir>/skills`) and passed an empty array as the skills, so
 * it reported 0 skills while `/capabilities` and the first screen reported the
 * real count. The scope order lives in `defaultSkillDirSpecs`; this wraps it so
 * a caller cannot invent a list or forget the load.
 */
import {
  defaultSkillDirSpecs,
  loadSkillCatalog,
  type SkillIssue,
  type SkillManifest,
  type SkillSkip,
} from './skill-registry.js';

export interface SkillSnapshot {
  skills: SkillManifest[];
  /** Discovery directories in precedence order, for the empty-catalog hint. */
  dirs: string[];
  issueCount: number;
  skipCount: number;
}

export interface SkillSnapshotOptions {
  workspaceDir: string;
  configDir: string;
  /** Called once per rejected SKILL.md. The caller decides how to surface it. */
  onSkip?: (skip: SkillSkip) => void;
  /** Called per non-fatal problem. Skips and issues are counted either way. */
  onIssue?: (issue: SkillIssue) => void;
}

export function loadSkillSnapshot(options: SkillSnapshotOptions): SkillSnapshot {
  const specs = defaultSkillDirSpecs(options.workspaceDir, options.configDir);
  let issueCount = 0;
  let skipCount = 0;
  const skills = loadSkillCatalog(specs, {
    onSkip(skip) {
      skipCount += 1;
      options.onSkip?.(skip);
    },
    onIssue(issue) {
      issueCount += 1;
      options.onIssue?.(issue);
    },
  });
  return { skills, dirs: specs.map((spec) => spec.dir), issueCount, skipCount };
}
