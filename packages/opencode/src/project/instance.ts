import { Log } from "@/util/log"
import { Context } from "../util/context"
import { Project } from "./project"
import { State } from "./state"
import { iife } from "@/util/iife"
import { GlobalBus } from "@/bus/global"
import { Worktree } from "@/worktree"

interface Context {
  directory: string
  worktree: string
  project: Project.Info
  // Session-specific worktree directory (overrides directory when set)
  sessionWorktree?: string
}
const context = Context.create<Context>("instance")
const cache = new Map<string, Promise<Context>>()

// Session worktree context - used to override directory for session-specific operations
const sessionContext = Context.create<{ sessionID?: string; worktreePath?: string }>("session-worktree")

export const Instance = {
  async provide<R>(input: { directory: string; init?: () => Promise<any>; fn: () => R }): Promise<R> {
    let existing = cache.get(input.directory)
    if (!existing) {
      Log.Default.info("creating instance", { directory: input.directory })
      existing = iife(async () => {
        const project = await Project.fromDirectory(input.directory)
        const ctx = {
          directory: input.directory,
          worktree: project.worktree,
          project,
        }
        await context.provide(ctx, async () => {
          await input.init?.()
        })
        return ctx
      })
      cache.set(input.directory, existing)
    }
    const ctx = await existing
    return context.provide(ctx, async () => {
      return sessionContext.provide({}, async () => {
        return input.fn()
      })
    })
  },

  /**
   * Provide a session-specific worktree context.
   * When active, Instance.directory will return the worktree path instead.
   */
  async provideSessionWorktree<R>(input: { sessionID: string; fn: () => R }): Promise<R> {
    const baseCtx = context.use()
    const worktreePath = await Worktree.create({
      sessionID: input.sessionID,
      repoPath: baseCtx.worktree,
    })
    
    Log.Default.info("providing session worktree", { 
      sessionID: input.sessionID, 
      worktreePath,
      originalDirectory: baseCtx.directory 
    })
    
    return sessionContext.provide({ 
      sessionID: input.sessionID, 
      worktreePath 
    }, async () => {
      return input.fn()
    })
  },

  get directory() {
    // If we have a session worktree, use that instead
    try {
      const session = sessionContext.use()
      if (session.worktreePath) {
        return session.worktreePath
      }
    } catch {
      // No session context, use default
    }
    return context.use().directory
  },

  /**
   * Get the original directory (not the session worktree)
   */
  get originalDirectory() {
    return context.use().directory
  },

  get worktree() {
    // If we have a session worktree, use that instead
    try {
      const session = sessionContext.use()
      if (session.worktreePath) {
        return session.worktreePath
      }
    } catch {
      // No session context, use default
    }
    return context.use().worktree
  },

  /**
   * Get the original worktree (not the session worktree)
   */
  get originalWorktree() {
    return context.use().worktree
  },

  get project() {
    return context.use().project
  },

  /**
   * Get the current session ID if in a session worktree context
   */
  get sessionID(): string | undefined {
    try {
      return sessionContext.use().sessionID
    } catch {
      return undefined
    }
  },

  state<S>(init: () => S, dispose?: (state: Awaited<S>) => Promise<void>): () => S {
    return State.create(() => Instance.originalDirectory, init, dispose)
  },
  async dispose() {
    Log.Default.info("disposing instance", { directory: Instance.originalDirectory })
    await State.dispose(Instance.originalDirectory)
    cache.delete(Instance.originalDirectory)
    GlobalBus.emit("event", {
      directory: Instance.originalDirectory,
      payload: {
        type: "server.instance.disposed",
        properties: {
          directory: Instance.originalDirectory,
        },
      },
    })
  },
  async disposeAll() {
    Log.Default.info("disposing all instances")
    for (const [_key, value] of cache) {
      const awaited = await value.catch(() => {})
      if (awaited) {
        await context.provide(await value, async () => {
          await Instance.dispose()
        })
      }
    }
    cache.clear()
  },
}
