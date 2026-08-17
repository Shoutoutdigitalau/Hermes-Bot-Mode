/**
 * Register the loader stubs before any test imports plugin.js.
 * Run with:  node --import ./test/register-stubs.mjs --test ./test/cockpit.test.mjs
 */
import { register } from 'node:module'

register(new URL('./plugin-sdk-stubs.mjs', import.meta.url))
