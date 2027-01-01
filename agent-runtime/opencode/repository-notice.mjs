import { providersLeftOut } from './repository-config.mjs';

// A script of its own: the plugin loads the module inside OpenCode's binary, where asking whether it is the program
// that was started fails, and with it the plugin.
const names = providersLeftOut({ directory: process.argv[2] });
if (names.length) console.log("[opencode] The repository's model providers are left out, sessions use their own: " + names.slice(0, 20).join(', '));
