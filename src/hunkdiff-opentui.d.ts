declare module "hunkdiff/opentui" {
  import type { JSX } from "react"

  export interface FileDiffMetadata {
    name: string
    [key: string]: any
  }

  export interface HunkDiffFile {
    id: string
    metadata: FileDiffMetadata
    language?: string
    path?: string
    patch?: string
  }

  export type HunkDiffThemeName = "graphite" | "midnight" | "paper" | "ember"
  export type HunkDiffLayout = "split" | "stack"

  export interface HunkDiffViewProps {
    diff?: HunkDiffFile
    layout?: HunkDiffLayout
    width: number
    theme?: HunkDiffThemeName
    showLineNumbers?: boolean
    showHunkHeaders?: boolean
    wrapLines?: boolean
    horizontalOffset?: number
    highlight?: boolean
    scrollable?: boolean
    selectedHunkIndex?: number
  }

  export function HunkDiffView(props: HunkDiffViewProps): JSX.Element | null

  export const HUNK_DIFF_THEME_NAMES: readonly HunkDiffThemeName[]

  export function parsePatchFiles(
    patchText: string,
    sourceLabel: string,
    normalize: boolean,
  ): Array<{ patchMetadata: string | null; files: FileDiffMetadata[] }>

  export function parseDiffFromFile(
    before: { cacheKey: string; contents: string; name: string },
    after: { cacheKey: string; contents: string; name: string },
    options: { context: number },
    normalize: boolean,
  ): FileDiffMetadata
}
