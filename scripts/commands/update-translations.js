import { exec } from 'child_process';
import { promisify } from 'util';
import https from 'https';
import fs from 'fs';
import {
	error,
	success,
	info,
	warning,
	gitFactory,
	verifyBuild,
} from '../utils.js';

const execPromise = promisify( exec );
const REQUIRED_TRANSLATION_PERCENTAGE = 85;
const POT_FILE_PATH = 'languages/wc-calypso-bridge.pot';

async function downloadTranslations( url, outputPath ) {
	return new Promise( ( resolve, reject ) => {
		const file = fs.createWriteStream( outputPath );

		https
			.get( url, ( response ) => {
				response.pipe( file );
				file.on( 'finish', () => {
					file.close();
					resolve();
				} );
			} )
			.on( 'error', ( err ) => {
				reject( err );
			} );
	} );
}

async function verifyLangData( langData ) {
	try {
		const parsedData = JSON.parse( langData );
		if (
			! parsedData.translation_sets ||
			! Array.isArray( parsedData.translation_sets )
		) {
			error( 'Invalid language data format.' );
			process.exit( 1 );
		}
	} catch ( err ) {
		error( 'Invalid language data format.' );
		return false;
	}
}

export default async function updateTranslations() {
	const wpPath = 'vendor/bin/wp';

	try {
		if ( ! fs.existsSync( wpPath ) ) {
			warning( 'wp not found, running composer install...' );
			await execPromise( 'composer install' );
		}

		// make-pot excludes src/, so every JS string comes from build/. That
		// directory is gitignored and absent on a clean checkout, and without
		// it the POT silently loses all JS strings.
		info( 'Building assets so the POT includes JS strings...' );
		await execPromise( 'npm run build' );

		const buildErrors = await verifyBuild();
		if ( buildErrors.length > 0 ) {
			return error(
				`Build verification failed:\n${ buildErrors.join( '\n' ) }`
			);
		}

		info( 'Executing wp i18n make-pot command...' );

		// If the `wp i18n make-pot` command generates an error, an exception is thrown
		await execPromise(
			`${ wpPath } i18n make-pot . ${ POT_FILE_PATH } --ignore-domain --exclude=src`
		);
		success( 'wp i18n make-pot command executed successfully.' );

		const git = gitFactory();
		const status = await git.status();

		const isPotFileUpdated =
			status.modified.includes( POT_FILE_PATH ) ||
			status.created.includes( POT_FILE_PATH );

		if ( isPotFileUpdated ) {
			info(
				`${ POT_FILE_PATH } updated. Changes will be added to the repository...`
			);
		}

		info( 'Retrieving language data from translate.wordpress.com...' );
		const langData = await new Promise( ( resolve, reject ) => {
			https
				.get(
					'https://translate.wordpress.com/api/projects/woocommerce/wc-calypso-bridge',
					( response ) => {
						let data = '';
						response.on( 'data', ( chunk ) => {
							data += chunk;
						} );
						response.on( 'end', () => {
							resolve( data );
						} );
					}
				)
				.on( 'error', ( err ) => {
					reject( err );
				} );
		} );

		if ( ! verifyLangData( langData ) ) {
			return false;
		}

		success( 'Language data retrieved successfully.' );

		const { translation_sets: translationSets } = JSON.parse( langData );

		const filteredSets = translationSets.filter(
			( set ) => set.percent_translated > REQUIRED_TRANSLATION_PERCENTAGE
		);

		for ( const lang of filteredSets ) {
			const {
				name: LANG_NAME,
				locale: LANG_LOCALE,
				slug: LANG_SLUG,
				wp_locale: LANG_WP_LOCALE,
			} = lang;

			if (
				LANG_NAME === undefined ||
				LANG_LOCALE === undefined ||
				LANG_SLUG === undefined
			) {
				error(
					'Missing required properties in language data. Skipping...'
				);
				continue;
			}

			// WordPress loads translation files by its own locale name, so a
			// set without one (Swiss French, fr-ch, for example) would produce
			// files no site ever loads.
			if ( ! LANG_WP_LOCALE ) {
				warning(
					`Skipping ${ LANG_NAME } (${ LANG_LOCALE }/${ LANG_SLUG }): it has no WordPress locale.`
				);
				continue;
			}

			// The API gives a variant set the same wp_locale as its default set
			// (German (Formal) comes back as de_DE), so writing both to that name
			// lets the variant overwrite the default. WordPress names variant
			// locales with the set's slug: de_DE_formal.
			const WP_LOCALE =
				'default' === LANG_SLUG
					? LANG_WP_LOCALE
					: `${ LANG_WP_LOCALE }_${ LANG_SLUG }`;

			const LANG_FILENAME = `languages/wc-calypso-bridge-${ WP_LOCALE }.po`;
			const poUrl = `https://translate.wordpress.com/projects/woocommerce/wc-calypso-bridge/${ LANG_LOCALE }/${ LANG_SLUG }/export-translations/?format=po`;

			info(
				`Downloading ${ LANG_NAME } (${ LANG_LOCALE }/${ LANG_SLUG } → ${ WP_LOCALE })...`
			);

			try {
				await downloadTranslations( poUrl, LANG_FILENAME );
				success( `${ LANG_FILENAME } downloaded successfully.` );

				await execPromise(
					`msgfmt ${ LANG_FILENAME } -o ${ LANG_FILENAME.replace(
						'.po',
						'.mo'
					) }`
				);

				await execPromise(
					`${ wpPath } i18n make-json ${ LANG_FILENAME }`
				);

				success( `${ LANG_FILENAME } compiled successfully.` );
			} catch ( err ) {
				error(
					`Error downloading or compiling ${ LANG_FILENAME }: ${ err.message }`
				);

				continue;
			}
		}

		info( 'Staging language files...' );
		await git.add( 'languages/*' );
		success( 'Language files staged successfully.' );

		info( 'Committing language files...' );
		await git.commit( 'Add new translation files' );
		success( 'Language files committed successfully.' );

		return success( 'Script execution completed.' );
	} catch ( err ) {
		if ( err.stdout ) {
			info( err.stdout );
		}
		if ( err.stderr ) {
			warning( err.stderr );
		}
		return error( 'Error executing the script: ' + err.message );
	}
}
