export async function safeFetch(url, options = {}) {
  // Merge default options with provided options
  const defaultOptions = {
    headers: {
      'Content-Type': 'application/json',
      ...options.headers,
    },
    ...options,
  };

  try {
    // Create abort controller for timeout management
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), options.timeout || 10000);

    // Execute fetch request with merged options and timeout control
    const response = await fetch(url, {
      ...defaultOptions,
      signal: options.signal || controller.signal,
    });

    clearTimeout(timeoutId);

    // Handle HTTP errors appropriately
    if (!response.ok) {
      // Don't throw for client errors (4xx) - return structured response instead
      if (response.status >= 400 && response.status < 500) {
        return {
          ok: false,
          status: response.status,
          data: null,
          error: `HTTP ${response.status}`,
        };
      }
      // Throw for server errors (5xx) to trigger retry logic
      throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    }

    // Parse successful response
    const data = await response.json();
    return {
      ok: true,
      status: response.status,
      data,
      error: null,
    };
  } catch (error) {
    // Log fetch failures for debugging
    console.warn(`Fetch failed for ${url}:`, error.message);
    
    // Handle specific error types with appropriate responses
    if (error.name === 'AbortError') {
      return {
        ok: false,
        status: 0,
        data: null,
        error: 'Request timeout',
      };
    }

    // Network connectivity issues
    if (error.message.includes('Failed to fetch') || error.message.includes('NetworkError')) {
      return {
        ok: false,
        status: 0,
        data: null,
        error: 'Network error - backend may be offline',
      };
    }

    // Generic error fallback
    return {
      ok: false,
      status: 0,
      data: null,
      error: error.message,
    };
  }
}

/**
 * Retry wrapper for critical API operations
 * Uses exponential backoff strategy for failed requests
 * @param {string} url - The URL to fetch from
 * @param {Object} options - Fetch options (passed to safeFetch)
 * @param {number} maxRetries - Maximum number of retry attempts (default: 3)
 * @returns {Object} Standardized response object from safeFetch
 */
export async function fetchWithRetry(url, options = {}, maxRetries = 3) {
  let lastError;
  
  // Attempt request up to maxRetries times
  for (let i = 0; i < maxRetries; i++) {
    const result = await safeFetch(url, options);
    
    // Return immediately on success
    if (result.ok) {
      return result;
    }
    
    lastError = result.error;
    
    // Don't retry client errors (4xx) - these won't resolve with retries
    if (result.status >= 400 && result.status < 500) {
      return result;
    }
    
    // Implement exponential backoff delay before retrying
    if (i < maxRetries - 1) {
      const delay = Math.pow(2, i) * 1000; // 1s, 2s, 4s, etc.
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  
  // Return failure response after all retries exhausted
  return {
    ok: false,
    status: 0,
    data: null,
    error: `Failed after ${maxRetries} retries: ${lastError}`,
  };
}