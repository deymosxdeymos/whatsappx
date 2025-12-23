/**
 * Retry utilities with exponential backoff for WhatsApp API calls
 */

export interface RetryOptions {
  maxAttempts: number
  initialDelay?: number
  maxDelay?: number
  exponential?: boolean
  onRetry?: (error: Error, attempt: number) => void
}

/**
 * Sleep for specified milliseconds
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Retry a function with configurable backoff
 */
export async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  options: RetryOptions
): Promise<T> {
  const {
    maxAttempts,
    initialDelay = 1000,
    maxDelay = 32000,
    exponential = true,
    onRetry,
  } = options

  let lastError: Error | undefined

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error as Error

      if (attempt === maxAttempts) {
        break
      }

      // Call retry callback if provided
      if (onRetry) {
        onRetry(lastError, attempt)
      }

      // Calculate delay
      let delay = initialDelay
      if (exponential) {
        delay = Math.min(initialDelay * Math.pow(2, attempt - 1), maxDelay)
      }

      console.warn(
        `[retry] Attempt ${attempt}/${maxAttempts} failed: ${lastError.message}. Retrying in ${delay}ms...`
      )

      await sleep(delay)
    }
  }

  throw lastError
}

/**
 * Retry for WhatsApp API calls (exponential backoff with cap)
 * Similar to retryDiscord but tuned for WhatsApp's behavior
 */
export async function retryWhatsApp<T>(
  fn: () => Promise<T>,
  maxBackoffMs: number = 32000
): Promise<T> {
  return retryWithBackoff(fn, {
    maxAttempts: 5,  // WhatsApp is generally more stable, fewer retries needed
    initialDelay: 1000,
    maxDelay: maxBackoffMs,
    exponential: true,
  })
}
