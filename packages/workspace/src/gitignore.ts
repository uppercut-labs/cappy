import { type ExecFileException, execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { isWithin } from "./paths.js";

export type GitIgnoreStatus = "ignored" | "not_ignored" | "outside_project" | "not_a_repository" | "git_unavailable";

export type GitIgnoreCheck = {
  readonly status: GitIgnoreStatus;
  /** Present when the managed root should be ignored but is not. */
  readonly warning?: string;
};

/** The real location of a path, or its absolute form when it cannot be resolved. */
function realOrResolved(target: string): Promise<string> {
  return realpath(target).catch((): string => path.resolve(target));
}

/**
 * Report whether a project-local managed root is ignored by Git. Cappy only
 * warns; it never edits `.gitignore` on its own.
 */
export async function checkGitIgnore(projectDir: string, root: string): Promise<GitIgnoreCheck> {
  // Compare real paths: a symlinked temp or home directory must not make the
  // default root look like it lives outside the project.
  const project: string = await realOrResolved(projectDir);
  const managedRoot: string = await realOrResolved(root);
  if (!isWithin(project, managedRoot) || managedRoot === project) {
    return { status: "outside_project" };
  }
  const relative: string = `${path.relative(project, managedRoot).split(path.sep).join("/")}/`;

  const exitCode: number | "missing" = await new Promise<number | "missing">((resolve: (value: number | "missing") => void): void => {
    execFile(
      "git",
      ["check-ignore", "--quiet", "--", relative],
      { cwd: project, windowsHide: true },
      (error: ExecFileException | null): void => {
        if (error === null) {
          resolve(0);
        } else if (error.code === "ENOENT") {
          resolve("missing");
        } else {
          resolve(typeof error.code === "number" ? error.code : 128);
        }
      },
    );
  });

  switch (exitCode) {
    case 0:
      return { status: "ignored" };
    case 1:
      return {
        status: "not_ignored",
        warning: `${relative} is not ignored by Git; add it to .gitignore so generated captures are not committed`,
      };
    case "missing":
      return { status: "git_unavailable" };
    default:
      return { status: "not_a_repository" };
  }
}
