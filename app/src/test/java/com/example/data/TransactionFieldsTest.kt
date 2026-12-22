package com.example.data

import com.google.firebase.firestore.util.CustomClassMapper
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** Saves and loads a transaction with Firestore's own mapper, which silently drops misnamed fields. */
class TransactionFieldsTest {

    private fun reload(t: Transaction): Transaction {
        @Suppress("UNCHECKED_CAST")
        val saved = CustomClassMapper.convertToPlainJavaTypes(t) as Map<String, Any?>
        return CustomClassMapper.convertToCustomClass(saved, Transaction::class.java, null)
    }

    @Test fun `every yes-no mark survives saving and loading`() {
        val t = Transaction(isIgnored = true, isLoanEmi = true, isSmartRule = true, isProbablyDuplicate = true)
        assertEquals(t, reload(t))
    }

    @Test fun `an ignored mark saved by an older version is read`() {
        val old = mapOf("transactionId" to "t1", "ignored" to true)
        assertTrue(CustomClassMapper.convertToCustomClass(old, Transaction::class.java, null).isIgnored)
    }
}
