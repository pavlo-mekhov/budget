/**
 * Firebase Storage and Cloud Functions, loaded the first time something needs them: attaching or opening a
 * receipt, or the callables (exporting or deleting your data, the shared businesses' calls). Nothing else uses
 * them, and they'd otherwise be in the bundle every page load parses; each needs the network anyway. In a module
 * of their own so tests can stand in for them: Jest runs no dynamic import() without an experimental Node flag.
 */
export const loadStorage = () => import('firebase/storage');
export const loadFunctions = () => import('firebase/functions');
