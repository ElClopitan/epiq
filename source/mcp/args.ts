import {EPIQ_VERSION} from '../version.js';

export const DEFAULT_HTTP_PORT = 8091;
export const DEFAULT_HTTP_HOST = '127.0.0.1';

const HELP = `epiq-mcp ${EPIQ_VERSION}

Usage: epiq-mcp [name]
       epiq-mcp --http [--port N] [--host ADDRESS] [--tokens FILE]

  name  the board identity this server writes under, e.g. claude/peter
        (equivalent to setting EPIQ_USER_NAME)

Options:
  -v, --version    print the version
  -h, --help       print this help
  --http           serve MCP over streamable HTTP at /mcp instead of stdio;
                   each client's bearer token names its identity
  --port N         port for --http (default ${DEFAULT_HTTP_PORT}; 0 picks a free one)
  --host ADDRESS   address for --http (default ${DEFAULT_HTTP_HOST}; 0.0.0.0 for the LAN)
  --tokens FILE    token file for --http (default mcp-tokens.json in the
                   global Epiq directory): {"tokens": {"<token>": "<name>"}}
`;

export type McpArgs =
	| {kind: 'none'}
	| {kind: 'name'; name: string}
	| {kind: 'print'; text: string}
	| {kind: 'http'; port: number; host: string; tokensPath?: string}
	| {kind: 'error'; message: string};

/**
 * A flag is never a name, or `epiq-mcp --version` would write as a contributor
 * called `--version`.
 */
const HTTP_VALUE_FLAGS = ['--port', '--host', '--tokens'] as const;
type HttpValueFlag = (typeof HTTP_VALUE_FLAGS)[number];

const isHttpValueFlag = (argument: string): argument is HttpValueFlag =>
	(HTTP_VALUE_FLAGS as readonly string[]).includes(argument);

// No name here: over HTTP a client's token names it, never the process.
const parseHttpArgs = (args: string[]): McpArgs => {
	const values: Partial<Record<HttpValueFlag, string>> = {};

	for (let index = 0; index < args.length; index++) {
		const argument = args[index] ?? '';
		if (argument === '--http') continue;

		if (!isHttpValueFlag(argument)) {
			return {
				kind: 'error',
				message: `Unknown argument ${argument} with --http; expected --port, --host or --tokens`,
			};
		}

		const value = args[++index];

		if (value === undefined || value === '' || value.startsWith('--')) {
			return {kind: 'error', message: `${argument} needs a value`};
		}

		values[argument] = value;
	}

	const port = Number(values['--port'] ?? DEFAULT_HTTP_PORT);

	if (!Number.isInteger(port) || port < 0 || port > 65_535) {
		return {
			kind: 'error',
			message: `--port must be a number from 0 to 65535, got ${values['--port']}`,
		};
	}

	return {
		kind: 'http',
		port,
		host: values['--host'] ?? DEFAULT_HTTP_HOST,
		...(values['--tokens'] ? {tokensPath: values['--tokens']} : {}),
	};
};

export const parseMcpArgs = (args: string[]): McpArgs => {
	if (args.includes('--http')) return parseHttpArgs(args);

	if (args.length > 1) {
		return {
			kind: 'error',
			message: `Expected at most one name argument, got ${args.length}`,
		};
	}

	const argument = args[0];

	if (argument === undefined) return {kind: 'none'};

	if (argument === '--version' || argument === '-v') {
		return {kind: 'print', text: `${EPIQ_VERSION}\n`};
	}

	if (argument === '--help' || argument === '-h') {
		return {kind: 'print', text: HELP};
	}

	if (argument.startsWith('-')) {
		return {
			kind: 'error',
			message: `Unknown option ${argument}; expected a name, e.g. epiq-mcp claude/peter`,
		};
	}

	return {kind: 'name', name: argument};
};
