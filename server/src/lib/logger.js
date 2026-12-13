import pino from 'pino';
import { config } from '../config/index.js';

// Structured JSON logs (easy to search in production). In development they're
// piped through pino-pretty for readability: see the "dev" npm scripts.
export const logger = pino({ level: config.logLevel });
