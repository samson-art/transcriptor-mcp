import { useApp, useHostStyles } from '@modelcontextprotocol/ext-apps/react';
import type { App } from '@modelcontextprotocol/ext-apps';
import React, { StrictMode, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AppShell } from '@shared/AppShell';
import { notifyHostAboutResize } from '@shared/resize';
import { styles } from '@shared/styles';
import { cuesFromFileResource } from '@shared/subtitleFile';
import { SubtitlesPanel } from '@shared/SubtitlesPanel';
import type { Cue, VideoMeta } from '@shared/types';

const READ_FAILED_MESSAGE = 'The viewer could not read this file. Open the file again.';

type FileInput = { name: string; resourceUri: string };

type View =
  | { state: 'waiting' }
  | { state: 'loading'; file: FileInput }
  | { state: 'ready'; file: FileInput; cues: Cue[] }
  | { state: 'error'; file: FileInput | null; message: string };

function readFileInput(args: Record<string, unknown> | undefined): FileInput | null {
  const file = args?.file as Partial<FileInput> | undefined;
  return typeof file?.name === 'string' && typeof file.resourceUri === 'string'
    ? { name: file.name, resourceUri: file.resourceUri }
    : null;
}

/** The viewer of a local .srt or .vtt file in the ChatGPT desktop app (#76). */
function SubtitleFileApp() {
  const [appRef, setAppRef] = useState<App | null>(null);
  const [view, setView] = useState<View>({ state: 'waiting' });
  // The file of the latest tool input: an answer for an earlier one must not replace its view.
  const currentUri = useRef<string | null>(null);

  const { isConnected, error } = useApp({
    appInfo: { name: 'SubtitleFileViewer', version: '1.0.0' },
    capabilities: {},
    onAppCreated: (app) => {
      setAppRef(app);
      app.ontoolinput = (input) => {
        const file = readFileInput(input.arguments);
        if (!file) {
          currentUri.current = null;
          setView({ state: 'error', file: null, message: READ_FAILED_MESSAGE });
          return;
        }
        currentUri.current = file.resourceUri;
        setView({ state: 'loading', file });
        // The host answers this read itself: the file does not go through the server.
        app
          .readServerResource({ uri: file.resourceUri })
          .then((result) => {
            if (currentUri.current !== file.resourceUri) return;
            const parsed = cuesFromFileResource(result);
            setView(
              'cues' in parsed
                ? { state: 'ready', file, cues: parsed.cues }
                : { state: 'error', file, message: parsed.error }
            );
          })
          .catch(() => {
            if (currentUri.current !== file.resourceUri) return;
            setView({ state: 'error', file, message: READ_FAILED_MESSAGE });
          });
      };
    },
  });

  useHostStyles(appRef);

  useEffect(() => {
    notifyHostAboutResize();
  }, [view]);

  if (error) {
    return <div style={styles.centered}>Error: {error.message}</div>;
  }
  if (!isConnected) {
    return <div style={styles.centered}>Connecting…</div>;
  }

  const file = view.state === 'waiting' ? null : view.file;
  // SubtitlesPanel resets its search when videoId changes, so the file URI stands in for it.
  const meta: VideoMeta = {
    videoId: file?.resourceUri ?? '',
    title: file?.name ?? null,
    url: null,
    duration: null,
    uploader: null,
    viewCount: null,
    thumbnail: null,
  };

  return (
    <AppShell title={file?.name ?? 'Subtitle file'}>
      {view.state === 'waiting' && <div style={styles.centered}>Waiting for a file…</div>}
      {view.state === 'loading' && <div style={styles.centered}>Reading the file…</div>}
      {view.state === 'error' && (
        <div style={styles.failure}>
          <p style={styles.failureText}>{view.message}</p>
        </div>
      )}
      {view.state === 'ready' && (
        <SubtitlesPanel cues={view.cues} status="ready" app={appRef} video={meta} />
      )}
    </AppShell>
  );
}

const rootElement = document.getElementById('root');

if (rootElement) {
  createRoot(rootElement).render(
    <StrictMode>
      <SubtitleFileApp />
    </StrictMode>
  );
}
