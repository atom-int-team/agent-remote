/**
 * Terminal QR code for pairing.
 *
 * Typing a 43-character base64url token into a phone keyboard is the worst step
 * in the whole setup, and it is the step a new user hits first. Point the camera
 * at the terminal instead.
 */

// @ts-expect-error - qrcode-terminal ships no type declarations
import qrcode from "qrcode-terminal";

export function printQr(text: string, log: (line: string) => void): void {
	try {
		qrcode.generate(text, { small: true }, (code: string) => {
			for (const line of code.split("\n")) log(`  ${line}`);
		});
	} catch (err) {
		// A missing QR is a papercut, not a reason to fail startup.
		log(`  (could not render a QR code: ${(err as Error).message})`);
	}
}
