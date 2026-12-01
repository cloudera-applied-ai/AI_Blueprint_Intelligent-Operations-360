/**
 * Utility functions for URL handling
 */

/**
 * Combines a base URL with a path, handling trailing/leading slashes properly
 * @param {string} baseUrl - The base URL (may or may not have trailing slash)
 * @param {string} path - The path to append (should start with /)
 * @returns {string} - Properly formatted URL
 */
export function combineUrl(baseUrl, path) {
  if (!baseUrl || !path) return '';
  
  // Remove trailing slash from base URL
  const cleanBase = baseUrl.replace(/\/$/, '');
  
  // Ensure path starts with /
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  
  return `${cleanBase}${cleanPath}`;
}

/**
 * Validates if a URL is properly formatted
 * @param {string} url - URL to validate
 * @returns {boolean} - Whether the URL is valid
 */
export function isValidUrl(url) {
  if (!url || typeof url !== 'string') return false;
  
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}