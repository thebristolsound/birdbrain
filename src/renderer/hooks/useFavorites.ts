import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { captureFavoritesQueryOptions, useCapturesMutations } from '@renderer/lib/api/captures'

// Shared empty default so the `data = []` fallback does not mint a new array
// (and therefore a new Set) on every render while the query has no data yet.
const NO_FAVORITE_IDS: string[] = []

export function useFavorites(caseId: string) {
  // Handed to the caller: until it holds data, no star says a Capture is not a favorite, and none
  // is offered, because its click toggles what is stored (#683).
  const favoritesRead = useQuery(captureFavoritesQueryOptions(caseId))
  const { data: favoriteIds = NO_FAVORITE_IDS, isLoading } = favoritesRead
  const favoritesUnread: 'reading' | 'failed' | undefined = favoritesRead.data
    ? undefined
    : favoritesRead.isError
      ? 'failed'
      : 'reading'
  const { toggleFavorite: toggleFavoriteMutation } = useCapturesMutations(caseId)

  const favorites = useMemo(() => new Set(favoriteIds), [favoriteIds])

  const toggleFavorite = async (captureId: string) => {
    await toggleFavoriteMutation.mutateAsync(captureId)
  }

  return { favorites, favoritesRead, favoritesUnread, toggleFavorite, isLoading }
}
