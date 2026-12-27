import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { captureFavoritesQueryOptions, useCapturesMutations } from '@renderer/lib/api/captures'
import type { ReadFailure } from '@renderer/components/ui'

// Shared empty default so the `data = []` fallback does not mint a new array
// (and therefore a new Set) on every render while the query has no data yet.
const NO_FAVORITE_IDS: string[] = []

export function useFavorites(caseId: string) {
  // Handed to the caller: until it holds data, no star says a Capture is not a favorite (#683).
  const favoritesRead = useQuery(captureFavoritesQueryOptions(caseId))
  const { data: favoriteIds = NO_FAVORITE_IDS, isLoading } = favoritesRead
  // No toggle is offered while this is set, because its click flips what is stored. A re-read that
  // failed counts, though the ids of the last good one stay: they may not be what is stored now.
  const favoritesUnread: 'reading' | 'failed' | undefined = favoritesRead.isError
    ? 'failed'
    : favoritesRead.data
      ? undefined
      : 'reading'
  // `failedRead` passes over a failed re-read, as its rows still show. Here it takes the star away.
  const favoritesFailure: ReadFailure | null = favoritesRead.isError
    ? {
        what: 'favorites',
        error: favoritesRead.error,
        onRetry: () => void favoritesRead.refetch()
      }
    : null
  const { toggleFavorite: toggleFavoriteMutation } = useCapturesMutations(caseId)

  const favorites = useMemo(() => new Set(favoriteIds), [favoriteIds])

  const toggleFavorite = async (captureId: string) => {
    await toggleFavoriteMutation.mutateAsync(captureId)
  }

  return {
    favorites,
    favoritesRead,
    favoritesUnread,
    favoritesFailure,
    toggleFavorite,
    isLoading
  }
}
