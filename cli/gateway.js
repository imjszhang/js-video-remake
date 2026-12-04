#!/usr/bin/env node
import { main } from './remake.js';

main(['gateway:serve', ...process.argv.slice(2)]).then((code) => { process.exitCode = code; });
