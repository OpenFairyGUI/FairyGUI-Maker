export const EDITOR_ONLINE_ORIGIN = 'https://editor.fairygui.dev/';
export const CANONICAL_SITE_ORIGIN = 'https://maker.fairygui.dev';
export const DEMO_ARCHIVE_PATH = '/demos/jelly-match-demo.zip';
export const DEMO_PROJECT_NAME = 'JellyMatchDemo';
export const DEMO_PROJECT_KEY = 'fairygui-maker-jelly-match-demo-v02';

export const SLACKER_ARCHIVE_PATH = '/demos/slacker-squad-demo.zip';
export const SLACKER_PROJECT_NAME = 'SlackerSquadDemo';
export const SLACKER_PROJECT_KEY = 'fairygui-maker-slacker-squad-demo-v03';

export interface EditorDeepLinkOptions {
  pkg?: string;
  com?: string;
  assetUrl?: string;
  archivePath?: string;
  projectName?: string;
  projectKey?: string;
}

/**
 * Builds a FairyGUI Editor Online remote-URL launch link per:
 * https://github.com/OpenFairyGUI/FairyGUI-Editor-Online/blob/main/docs/remote-url-import.md
 *
 * Uses a stable `projectKey` so all screen deep-links reuse the same cached
 * browser workspace (OPFS / IndexedDB) after the first download.
 */
export function buildEditorOnlineUrl(options: EditorDeepLinkOptions = {}): string {
  const archivePath = options.archivePath ?? DEMO_ARCHIVE_PATH;
  const assetUrl = options.assetUrl ?? `${CANONICAL_SITE_ORIGIN}${archivePath}`;
  const params = new URLSearchParams({
    asset: assetUrl,
    format: 'zip',
    name: options.projectName ?? DEMO_PROJECT_NAME,
    projectKey: options.projectKey ?? DEMO_PROJECT_KEY,
  });
  if (options.pkg) params.set('pkg', options.pkg);
  if (options.com) params.set('com', options.com);
  return `${EDITOR_ONLINE_ORIGIN}?${params.toString()}`;
}

export const DEMO_DEFAULT_EDITOR_URL = buildEditorOnlineUrl({
  pkg: 'Main',
  com: '045rt18j',
});

export const SLACKER_DEFAULT_EDITOR_URL = buildEditorOnlineUrl({
  archivePath: SLACKER_ARCHIVE_PATH,
  projectName: SLACKER_PROJECT_NAME,
  projectKey: SLACKER_PROJECT_KEY,
  pkg: 'App',
  com: 'ssap0001',
});
