import template from "../../../scripts/authorize-key.sh.in?raw";

/** Only public-key data is interpolated; it remains a shell literal even when
 * its comment contains quotes or shell syntax. The CLI uses this same template.
 */
export function keyAppendCommand(alias: string, publicKey: string): string | undefined {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(alias)) return undefined;
	const key = publicKey.trim();
	if (/[\x00-\x08\x0a-\x1f\x7f]/.test(key)) return undefined;
	const parts = key.match(/^(ssh-[\w-]+|ecdsa-[\w@.-]+|sk-[\w@.-]+)[ \t]+([A-Za-z0-9+/]+={0,3})(?:[ \t]+[^\r\n]*)?$/);
	if (!parts) return undefined;
	const quote = (value: string): string => "'" + value.replace(/'/g, "'\"'\"'") + "'";
	const values: Record<string, string> = {
		__AR_ALIAS__: alias,
		__AR_PUBLIC_KEY__: key,
		__AR_KEY_BLOB__: parts[2]!,
		__AR_KEY_TYPE__: parts[1]!,
	};
	return template.replace(/__AR_(?:ALIAS|PUBLIC_KEY|KEY_BLOB|KEY_TYPE)__/g, token => quote(values[token]!)).trim();
}
