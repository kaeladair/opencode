import { Log } from "@/util/log"
import { $ } from "bun"
import path from "path"
import { Global } from "@/global"
import fs from "fs/promises"

export namespace Worktree {
  const log = Log.create({ service: "worktree" })
  
  // Directory where worktrees are stored
  const WORKTREES_DIR = path.join(Global.Path.state, "worktrees")
  
  // Map of sessionID -> worktree path
  const sessionWorktrees = new Map<string, string>()

  /**
   * Create a worktree for a session
   */
  export async function create(input: {
    sessionID: string
    repoPath: string
  }): Promise<string> {
    const { sessionID, repoPath } = input
    
    // Check if we already have a worktree for this session
    const existing = sessionWorktrees.get(sessionID)
    if (existing) {
      log.info("reusing existing worktree", { sessionID, path: existing })
      return existing
    }

    // Check if this is a git repo
    const isGit = await $`git -C ${repoPath} rev-parse --is-inside-work-tree`.quiet().nothrow()
    if (isGit.exitCode !== 0) {
      log.info("not a git repo, skipping worktree creation", { repoPath })
      return repoPath
    }

    // Ensure worktrees directory exists
    await fs.mkdir(WORKTREES_DIR, { recursive: true })

    // Generate worktree path
    const safeName = sessionID.replace(/[^a-zA-Z0-9.-]/g, "_")
    const worktreePath = path.join(WORKTREES_DIR, safeName)

    // Check if worktree already exists on disk
    try {
      await fs.access(worktreePath)
      log.info("worktree exists on disk, reusing", { sessionID, path: worktreePath })
      sessionWorktrees.set(sessionID, worktreePath)
      return worktreePath
    } catch {
      // Worktree doesn't exist, create it
    }

    // Get current HEAD
    const head = await $`git -C ${repoPath} rev-parse HEAD`.quiet().nothrow()
    if (head.exitCode !== 0) {
      log.error("failed to get HEAD", { repoPath, error: head.stderr.toString() })
      return repoPath
    }
    const headCommit = head.stdout.toString().trim()

    // Create detached worktree
    log.info("creating worktree", { sessionID, path: worktreePath, commit: headCommit })
    const result = await $`git -C ${repoPath} worktree add --detach ${worktreePath} ${headCommit}`.quiet().nothrow()
    
    if (result.exitCode !== 0) {
      log.error("failed to create worktree", { 
        sessionID, 
        path: worktreePath, 
        error: result.stderr.toString() 
      })
      return repoPath
    }

    sessionWorktrees.set(sessionID, worktreePath)
    log.info("created worktree", { sessionID, path: worktreePath })
    return worktreePath
  }

  /**
   * Get the worktree path for a session
   */
  export function get(sessionID: string): string | undefined {
    return sessionWorktrees.get(sessionID)
  }

  /**
   * Remove a worktree for a session
   */
  export async function remove(input: {
    sessionID: string
    repoPath: string
  }): Promise<void> {
    const { sessionID, repoPath } = input
    const worktreePath = sessionWorktrees.get(sessionID)
    
    if (!worktreePath) {
      log.info("no worktree to remove", { sessionID })
      return
    }

    log.info("removing worktree", { sessionID, path: worktreePath })
    
    // Remove the worktree
    await $`git -C ${repoPath} worktree remove --force ${worktreePath}`.quiet().nothrow()
    await $`rm -rf ${worktreePath}`.quiet().nothrow()
    await $`git -C ${repoPath} worktree prune`.quiet().nothrow()
    
    sessionWorktrees.delete(sessionID)
    log.info("removed worktree", { sessionID })
  }

  /**
   * List all active worktrees
   */
  export function list(): Map<string, string> {
    return new Map(sessionWorktrees)
  }

  /**
   * Check if worktree has uncommitted changes
   */
  export async function isDirty(sessionID: string): Promise<boolean> {
    const worktreePath = sessionWorktrees.get(sessionID)
    if (!worktreePath) return false

    const status = await $`git -C ${worktreePath} status --porcelain`.quiet().nothrow()
    return status.stdout.toString().trim().length > 0
  }

  /**
   * Commit changes in a worktree
   */
  export async function commit(input: {
    sessionID: string
    message: string
  }): Promise<string | null> {
    const { sessionID, message } = input
    const worktreePath = sessionWorktrees.get(sessionID)
    if (!worktreePath) return null

    await $`git -C ${worktreePath} add -A`.quiet().nothrow()
    const result = await $`git -C ${worktreePath} commit -m ${message}`.quiet().nothrow()
    
    if (result.exitCode !== 0) {
      log.error("failed to commit", { sessionID, error: result.stderr.toString() })
      return null
    }

    const hash = await $`git -C ${worktreePath} rev-parse HEAD`.quiet().nothrow()
    return hash.stdout.toString().trim()
  }

  /**
   * Merge worktree changes back to main repo
   */
  export async function merge(input: {
    sessionID: string
    repoPath: string
    message: string
  }): Promise<{ success: boolean; error?: string; commits?: number }> {
    const { sessionID, repoPath, message } = input
    const worktreePath = sessionWorktrees.get(sessionID)
    
    if (!worktreePath) {
      return { success: false, error: "No worktree found" }
    }

    // Commit any uncommitted changes
    const dirty = await isDirty(sessionID)
    if (dirty) {
      await commit({ sessionID, message })
    }

    // Get base commit (where worktree branched from)
    const baseResult = await $`git -C ${repoPath} rev-parse HEAD`.quiet().nothrow()
    const base = baseResult.stdout.toString().trim()

    // Get commits to cherry-pick
    const logResult = await $`git -C ${worktreePath} log --oneline ${base}..HEAD`.quiet().nothrow()
    const commits = logResult.stdout.toString().trim().split("\n").filter(c => c)

    if (commits.length === 0) {
      return { success: true, commits: 0 }
    }

    // Cherry-pick each commit
    for (const line of commits.reverse()) {
      const hash = line.split(" ")[0]
      const pick = await $`git -C ${repoPath} cherry-pick ${hash}`.quiet().nothrow()
      
      if (pick.exitCode !== 0) {
        await $`git -C ${repoPath} cherry-pick --abort`.quiet().nothrow()
        return { success: false, error: `Conflict on ${hash}` }
      }
    }

    return { success: true, commits: commits.length }
  }
}
