/**
 * Standalone /about page theme sync & version hydration (CSP script-src 'self' compliant).
 */
import { syncDocsSession, syncDocsTheme } from './docs-common.js';

syncDocsTheme();
syncDocsSession({ versionIds: ['aboutVersion', 'aboutFooterVer'] });
