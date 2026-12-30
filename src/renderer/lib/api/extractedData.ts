import { queryOptions, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { queryKeys } from '@renderer/lib/api/keys'
import { birdbrain } from '@renderer/lib/birdbrain'

export const extractedDataCategoriesQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.extractedDataCategories(caseId),
    queryFn: () => birdbrain.extractedData.categories(caseId),
    enabled: !!caseId
  })

export const extractedDataSubcategoriesQueryOptions = (caseId: string, category: string) =>
  queryOptions({
    queryKey: queryKeys.extractedDataSubcategories(caseId, category),
    queryFn: () => birdbrain.extractedData.subcategories(caseId, category),
    enabled: !!caseId && !!category
  })

export const extractedDataItemsQueryOptions = (
  caseId: string,
  category: string,
  subcategory: string
) =>
  queryOptions({
    queryKey: queryKeys.extractedDataItems(caseId, category, subcategory),
    queryFn: () => birdbrain.extractedData.items(caseId, category, subcategory),
    enabled: !!caseId && !!category && !!subcategory
  })

export const extractedDataCountQueryOptions = (caseId: string) =>
  queryOptions({
    queryKey: queryKeys.extractedDataCount(caseId),
    queryFn: () => birdbrain.extractedData.count(caseId),
    enabled: !!caseId
  })

export const extractedDataSearchQueryOptions = (caseId: string, query: string) =>
  queryOptions({
    queryKey: queryKeys.extractedDataSearch(caseId, query),
    queryFn: () => birdbrain.extractedData.search(caseId, query),
    enabled: !!caseId && query.trim().length > 0
  })

// Every read of a Case's Extracted Data and of the fields extracted with it. The kind stands before
// the Case in these keys, so no one prefix covers them.
export function invalidateExtractedData(client: QueryClient, caseId: string): void {
  client.invalidateQueries({ queryKey: ['extractedData', 'categories', caseId] })
  client.invalidateQueries({ queryKey: ['extractedData', 'count', caseId] })
  client.invalidateQueries({ queryKey: ['extractedData', 'subcategories', caseId] })
  client.invalidateQueries({ queryKey: ['extractedData', 'items', caseId] })
  client.invalidateQueries({ queryKey: ['extractedData', 'search', caseId] })
  client.invalidateQueries({ queryKey: queryKeys.fieldSearchAll(caseId) })
}

export function useExtractedDataMutations(caseId: string) {
  const queryClient = useQueryClient()

  const reprocess = useMutation({
    mutationFn: () => birdbrain.extractedData.reprocess(caseId),
    onSuccess: () => invalidateExtractedData(queryClient, caseId),
    meta: { action: 'reprocess extracted data' }
  })

  return { reprocess }
}
