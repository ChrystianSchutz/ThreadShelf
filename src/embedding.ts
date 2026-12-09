import { dataPath } from './paths.js';

interface PipelineOutput {
  readonly data: Float32Array;
  readonly dims?: number[];
}

type Pipeline = (
  text: string | string[],
  options: Record<string, unknown>,
) => Promise<PipelineOutput>;

const MODEL = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';
const DIMENSION = 384;

export const getDimension = (): number => {
  return DIMENSION;
};

const loadPipeline = async (): Promise<Pipeline> => {
  const { env, pipeline } = await import('@huggingface/transformers');
  // Transformers.js caches model weights inside its own node_modules folder by
  // default. For an `npx threadshelf` install that directory is disposable, so
  // the ~50 MB model would be re-downloaded on every run. Keep it with the
  // user's data instead.
  env.cacheDir = process.env.THREADSHELF_MODEL_CACHE || dataPath('modelCache');
  return (await pipeline('feature-extraction', MODEL, {
    dtype: 'q8',
    progress_callback: (p: unknown) => {
      const info = p as { status?: string; file?: string; progress?: number };
      if (info.status === 'progress') console.error('[embedding]', info.file, info.progress);
    },
  })) as Pipeline;
};

// On Windows, a model file that another process is downloading into the same
// cache (the server and the MCP server on first run) cannot be renamed into
// place, which fails with EPERM/EBUSY/EACCES. The other process usually finishes
// the file, so a short retry loads the cached copy.
const isFileLockError = (error: unknown): boolean =>
  ['EPERM', 'EBUSY', 'EACCES'].includes(String((error as { code?: unknown })?.code));

const loadWithRetry = async (
  load: () => Promise<Pipeline>,
  retryDelaysMs: readonly number[],
): Promise<Pipeline> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await load();
    } catch (error) {
      if (attempt >= retryDelaysMs.length || !isFileLockError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
    }
  }
};

export const createEmbedder = (
  load: () => Promise<Pipeline>,
  { retryDelaysMs = [500, 2000, 5000] }: { retryDelaysMs?: readonly number[] } = {},
) => {
  let pipeline: Promise<Pipeline> | undefined;
  return async (texts: string[]): Promise<number[][]> => {
    if (texts.length === 0) return [];
    pipeline ??= loadWithRetry(load, retryDelaysMs).catch((error) => {
      pipeline = undefined;
      throw error;
    });
    const pipe = await pipeline;
    const options = { pooling: 'mean', normalize: true };

    try {
      const out = await pipe(texts, options);
      const data = Array.from(out.data);
      const batchSize = out.dims?.[0] === texts.length ? texts.length : texts.length === 1 ? 1 : 0;
      if (batchSize > 0 && data.length % batchSize === 0) {
        const stride = data.length / batchSize;
        return texts.map((_, index) => data.slice(index * stride, (index + 1) * stride));
      }
    } catch (e) {
      if (texts.length === 1) throw e;
    }

    const results: number[][] = [];
    for (const text of texts) {
      const out = await pipe(text, options);
      results.push(Array.from(out.data));
    }
    return results;
  };
};

export const embed = createEmbedder(loadPipeline);

export const embedOne = async (text: string): Promise<number[]> => {
  const [v] = await embed([text]);
  return v!;
};
