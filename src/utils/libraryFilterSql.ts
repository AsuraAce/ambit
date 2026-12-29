import { resourceReferenceEqualsSql, type buildSqlWhereClause } from './sqlHelpers';

/**
 * The library filter as one condition, for a read that starts from the images themselves. `buildSqlWhereClause`
 * leaves a single LoRA and a manual collection out of its text, because the gallery's readers join them.
 */
export const toStandaloneWhere = ({
    where,
    params,
    collectionId,
    loraName,
}: ReturnType<typeof buildSqlWhereClause>): { where: string; params: unknown[] } => {
    const conditions = [where];
    const allParams: unknown[] = [...params];

    if (collectionId) {
        // As in searchRepo, a collection outside the current owner scope gives no images (#572).
        conditions.push(
            'id IN (SELECT ci.image_id FROM collection_images ci WHERE ci.collection_id = ? AND ci.collection_id IN (SELECT id FROM scoped_collections))'
        );
        allParams.push(collectionId);
    }
    if (loraName) {
        conditions.push(`id IN (SELECT il.image_id FROM image_loras il WHERE ${resourceReferenceEqualsSql('il.lora_name')})`);
        allParams.push(loraName);
    }

    return { where: conditions.join(' AND '), params: allParams };
};
