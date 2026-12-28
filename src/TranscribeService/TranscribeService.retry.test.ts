import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { OpenAI } from 'openai';
import { Response } from 'node-fetch';
import { TranscribeService } from './TranscribeService';

jest.mock('../audio/chunker', () => ({ getAudioDuration: () => 1 }));
jest.mock('../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
}));

describe('transcription retry budget with the real OpenAI SDK', () => {
  const audio = Buffer.from('synthetic test audio');
  let directory: string;
  let filePath: string;
  let service: TranscribeService;
  let fetch: jest.Mock;
  let bodies: Buffer[];

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'transcribe-retry-'));
    filePath = path.join(directory, 'audio.wav');
    fs.writeFileSync(filePath, audio);
    bodies = [];
    fetch = jest.fn();
    service = new TranscribeService('test-key');
    // Keep SDK request construction and error normalization real, but never
    // make a network call. Shorten only the outer backoff delay for the tests.
    const internals = service as unknown as {
      openai: OpenAI;
      retryWithBackoff: <T>(
        fn: () => Promise<T>,
        retries?: number,
        delay?: number
      ) => Promise<T>;
    };
    internals.openai = new OpenAI({
      apiKey: 'test-key',
      fetch: async (url, options) => {
        const chunks: Buffer[] = [];
        for await (const chunk of options?.body as Readable) {
          chunks.push(Buffer.from(chunk));
        }
        bodies.push(Buffer.concat(chunks));
        return fetch(url, options);
      }
    });
    const retry = internals.retryWithBackoff.bind(service);
    jest
      .spyOn(internals, 'retryWithBackoff')
      .mockImplementation((fn, retries) => retry(fn, retries, 1));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  const dial = () => ({
    filePath,
    model: 'gpt-4o-transcribe-diarize' as const
  });

  const success = () =>
    new Response(
      JSON.stringify({
        speakers: [{ id: 'A', segments: [{ start: 0, end: 1, text: 'Hello' }] }]
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );

  function expectAudioOnEverySend(attempts: number) {
    expect(fetch).toHaveBeenCalledTimes(attempts);
    expect(bodies).toHaveLength(attempts);
    for (const body of bodies) {
      expect(body.includes(audio)).toBe(true);
    }
  }

  const transportErrors = [
    ['connection', () => new Error('ECONNRESET socket hang up')],
    [
      'timeout',
      () => Object.assign(new Error('aborted'), { name: 'AbortError' })
    ]
  ] as const;

  it.each(transportErrors)('recovers from a %s failure', async (_, error) => {
    fetch.mockRejectedValueOnce(error()).mockResolvedValueOnce(success());
    await expect(service.transcribeLocalFile(dial())).resolves.toEqual([
      { start: 0, end: 1, text: '[A] Hello' }
    ]);
    expectAudioOnEverySend(2);
  });

  it.each(transportErrors)(
    'caps a persistent %s failure at four sends',
    async (_, error) => {
      fetch.mockRejectedValue(error());
      await expect(service.transcribeLocalFile(dial())).rejects.toMatchObject({
        code: 'TRANSCRIPTION_FAILED'
      });
      expectAudioOnEverySend(4);
    }
  );

  it('recovers from a 503 with the original audio on each send', async () => {
    fetch
      .mockResolvedValueOnce(new Response('Unavailable', { status: 503 }))
      .mockResolvedValueOnce(success());
    await expect(service.transcribeLocalFile(dial())).resolves.toEqual([
      { start: 0, end: 1, text: '[A] Hello' }
    ]);
    expectAudioOnEverySend(2);
  });

  it.each([
    [429, 4, 'RATE_LIMITED'],
    [503, 4, 'TRANSCRIPTION_FAILED'],
    [400, 1, 'INVALID_REQUEST'],
    [401, 1, 'UNAUTHORIZED']
  ])(
    'sends %i response only within its budget',
    async (status, attempts, code) => {
      fetch.mockImplementation(async () => new Response('Error', { status }));
      await expect(service.transcribeLocalFile(dial())).rejects.toMatchObject({
        code
      });
      expectAudioOnEverySend(attempts);
    }
  );
});
