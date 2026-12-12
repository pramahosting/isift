// The signing libraries expect Node's Buffer. This must be imported before them.
import { Buffer } from 'buffer';
(globalThis as any).Buffer ||= Buffer;
