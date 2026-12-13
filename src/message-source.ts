/**
 * Message-source identity owned by this plugin.
 *
 * DSH 0.3 replaced the shared `{ kind: 'plugin', plugin }` wrapper with a
 * merge-extensible source map: every producer declares its own `kind` in its
 * own module. Consumers that do not know this kind fall through and render the
 * message as ordinary user content, which is exactly how a `/edit_image`
 * result should read in the conversation.
 */

declare module '@deepseek-ai/dsh-llm/message' {
  interface MessageSourceMap {
    /** `/edit_image` result appended by dsh-imagegen. */
    'plugin:dsh-imagegen': { kind: 'plugin:dsh-imagegen' }
  }
}

export {}
