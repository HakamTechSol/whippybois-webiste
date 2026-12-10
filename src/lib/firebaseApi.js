import {
  createUserWithEmailAndPassword,
  fetchSignInMethodsForEmail,
  sendEmailVerification,
  signOut,
  updateProfile,
} from 'firebase/auth'
import {
  addDoc,
  collection,
  doc,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
} from 'firebase/firestore'
import { auth, db, isFirebaseConfigured } from './firebase'

const BOOKINGS_COLLECTION = 'eventBookings'

function assertConfigured() {
  if (!isFirebaseConfigured) {
    throw new Error(
      'Firebase is not configured. Add the VITE_FIREBASE_* environment variables to your .env file.',
    )
  }
}

function randomHex(length) {
  try {
    const bytes = new Uint8Array(length)
    crypto.getRandomValues(bytes)
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  } catch {
    let output = ''
    for (let i = 0; i < length * 2; i += 1) {
      output += Math.floor(Math.random() * 16).toString(16)
    }
    return output
  }
}

function generateReferenceId() {
  return `WB-${new Date().getFullYear()}-${randomHex(3).toUpperCase()}`
}

function generateResponseToken() {
  return `${randomHex(24)}${Date.now().toString(36)}`
}

function coerceEventDate(value, time) {
  if (!value) return null
  if (value instanceof Date) return value
  const text = String(value)
  const clock = time || '00:00'
  const parsed = new Date(text.includes('T') ? text : `${text}T${clock}`)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function buildBookingDoc(payload) {
  const eventDate = coerceEventDate(payload.event_date, payload.event_time)
  const budgetMin = payload.budget_min ?? null
  const budgetMax = payload.budget_max ?? null
  const currentUser = auth?.currentUser

  return {
    userId: currentUser?.uid || null,
    userEmail: String(payload.email || currentUser?.email || '').trim().toLowerCase(),
    userName: String(payload.customer_name || currentUser?.displayName || '').trim(),
    userPhone: String(payload.phone || '').trim(),
    eventType: payload.event_type || '',
    eventDate: eventDate ? Timestamp.fromDate(eventDate) : null,
    eventTime: payload.event_time || '',
    durationMinutes: payload.duration_minutes ?? null,
    numberOfPeople: payload.guest_count ?? null,
    specialRequests: payload.message ?? '',
    estimatedPrice: null,
    currency: payload.currency || 'GBP',
    location: {
      address: String(payload.location || '').trim(),
      lat: null,
      lng: null,
    },
    budgetMin,
    budgetMax,
    budget: budgetMax ?? budgetMin ?? null,
    referenceId: generateReferenceId(),
    responseToken: generateResponseToken(),
    status: 'pending',
    adminQuote: null,
    adminNotes: '',
    quoteResponse: 'none',
    source: 'website',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  }
}

async function addAdminNotification(payload) {
  try {
    await addDoc(collection(db, 'notifications'), {
      ...payload,
      body: payload.message,
      forAdmin: true,
      forCustomer: false,
      audience: 'admin',
      read: false,
      createdAt: serverTimestamp(),
      sentAt: serverTimestamp(),
    })
  } catch {
    // notifications are best-effort; the quote itself must still save
  }
}

export async function submitQuoteRequest(payload) {
  assertConfigured()
  try {
    const booking = buildBookingDoc(payload)
    const document = await addDoc(collection(db, BOOKINGS_COLLECTION), booking)
    await addAdminNotification({
      type: 'new_quote_request',
      title: 'New quote request',
      message: `${booking.userName || 'A customer'} requested a quote for ${
        booking.eventType || 'an event'
      }.`,
      quoteId: document.id,
      referenceId: booking.referenceId,
      email: booking.userEmail,
    })
    return { id: document.id }
  } catch (error) {
    if (error?.code === 'permission-denied') {
      throw new Error('We could not submit your request right now. Please try again.')
    }
    throw new Error(error?.message || 'Failed to submit request')
  }
}

export async function checkEmailExists(email) {
  assertConfigured()
  const normalized = String(email || '').trim().toLowerCase()

  try {
    const methods = await fetchSignInMethodsForEmail(auth, normalized)
    return methods.length > 0
  } catch (error) {
    if (error?.code === 'auth/invalid-email') {
      throw new Error('That email doesn’t look right.')
    }
    throw new Error('We couldn’t check whether this email has an account.')
  }
}

export async function createCustomerAccount({ email, password, full_name }) {
  assertConfigured()
  const credentials = await createUserWithEmailAndPassword(auth, email, password)
  const user = credentials.user

  await updateProfile(user, { displayName: full_name }).catch(() => {})

  const now = serverTimestamp()
  await Promise.all([
    setDoc(doc(db, 'customers', user.uid), {
      fullName: full_name,
      email: String(email).trim().toLowerCase(),
      phone: '',
      createdAt: now,
    }).catch(() => {}),
    setDoc(
      doc(db, 'users', user.uid),
      {
        fullName: full_name,
        email: String(email).trim().toLowerCase(),
        role: 'customer',
        createdAt: now,
      },
      { merge: true },
    ).catch(() => {}),
    sendEmailVerification(user).catch(() => {}),
  ])

  return { uid: user.uid, email: user.email }
}

export async function signOutCustomer() {
  if (!auth?.currentUser) return
  await signOut(auth).catch(() => {})
}

export async function respondToQuote({ quote_id, token, action, rejection_reason }) {
  assertConfigured()

  const accepted = action === 'accept'
  const patch = accepted
    ? {
        status: 'completed',
        quoteResponse: 'accepted',
        rejectionReason: '',
        customerRespondedAt: serverTimestamp(),
        respondedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        responseTokenCheck: token,
      }
    : {
        status: 'cancelled',
        quoteResponse: 'rejected',
        rejectionReason: rejection_reason || '',
        customerRespondedAt: serverTimestamp(),
        respondedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        responseTokenCheck: token,
      }

  try {
    await updateDoc(doc(db, BOOKINGS_COLLECTION, quote_id), patch)
    await addAdminNotification({
      type: accepted ? 'quote_accepted' : 'quote_rejected',
      title: accepted ? 'Quote accepted' : 'Quote rejected',
      message: `A customer ${accepted ? 'accepted' : 'declined'} quote ${quote_id}.`,
      quoteId: quote_id,
    })
    return { ok: true, action, quote_id }
  } catch (error) {
    if (error?.code === 'permission-denied' || error?.code === 'not-found') {
      return {
        ok: false,
        action,
        quote_id,
        error: 'This link is no longer valid — the quote may have already been answered or cancelled.',
      }
    }
    throw new Error(error?.message || 'Something went wrong. Please try again.')
  }
}
