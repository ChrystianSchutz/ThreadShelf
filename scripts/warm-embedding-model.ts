// Downloads and loads the local embedding model once before the test suites.
// CI runs this so parallel test files never download the model themselves
// while their timeouts are running.
import { embedOne } from '../src/embedding.js';

const started = Date.now();
const vector = await embedOne('warm up');
console.log(`Embedding model ready (${vector.length} dimensions, ${Date.now() - started} ms)`);
