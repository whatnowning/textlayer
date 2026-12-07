// The edit format the editor sends to the core on save.

/**
 * Final shape of a block's inline content. `key` identifies an existing node
 * (from the file, or created by TextLayer and already saved); an unknown key
 * starting with "n" is a node TextLayer created since the last save.
 */
export type FNode =
  | { t: 'text'; key: string; value: string }
  | { t: 'el'; key: string; tag: string; children: FNode[] }
  | { t: 'br'; key: string }
  /** An existing node kept exactly as it is (comment, image, nested block…). */
  | { t: 'orig'; key: string };

export type SaveOp =
  | { type: 'text'; key: string; value: string }
  | { type: 'rewrite'; root: string; children: FNode[] };
