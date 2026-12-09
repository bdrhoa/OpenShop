import { useEffect, useState } from 'react'
import { useSearchParams, Link } from 'react-router-dom'
import { Button } from '../../components/ui/button'
import { Footer } from '../../components/storefront/Footer'
import { CheckCircle, Package, ArrowLeft } from 'lucide-react'

export function Success() {
  const [searchParams] = useSearchParams()
  const [sessionData, setSessionData] = useState(null)
  const [loading, setLoading] = useState(true)
  const sessionId = searchParams.get('session_id')

  useEffect(() => {
    if (!sessionId) {
      setLoading(false)
      return
    }
    const controller = new AbortController()
    let timer
    let polls = 0
    async function loadSession() {
      try {
        const response = await fetch(`/api/checkout-session/${sessionId}`, { signal: controller.signal })
        if (response.ok) {
          const data = await response.json()
          if (controller.signal.aborted) return
          setSessionData(data)
          if (data.orderStatus === 'processing' && polls++ < 8) {
            timer = setTimeout(loadSession, 2000)
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) console.error('Error fetching session data:', error)
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    void loadSession()
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [sessionId])

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <div className="text-center">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-green-600 mx-auto mb-4"></div>
          <p className="text-slate-600">Processing your order...</p>
        </div>
      </div>
    )
  }

  if (!sessionId) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center">
        <div className="w-full max-w-md bg-white rounded-lg shadow-md border border-slate-200 p-8 text-center">
          <Package className="w-16 h-16 text-slate-400 mx-auto mb-4" />
          <h1 className="text-2xl font-bold text-slate-900 mb-2">Order not found</h1>
          <p className="text-slate-600 mb-6">
            We couldn't find your order information. If you just checked out, check your email for confirmation.
          </p>
          <Link to="/">
            <Button>
              <ArrowLeft className="w-4 h-4 mr-2" />
              Back to Store
            </Button>
          </Link>
        </div>
      </div>
    )
  }

  const statuses = {
    processing: 'Order processing',
    review: 'Payment received. Order under review',
    refund_pending: 'Order declined. Refund pending',
    refund_failed: 'Order declined. Refund unresolved',
    refunded: 'Order declined. Payment refunded',
  }
  const status = sessionData ? statuses[sessionData.orderStatus] : 'Order status unavailable'

  return (
    <div className="min-h-screen bg-slate-50">
      <div className="flex items-center justify-center min-h-screen">
        <div className="w-full max-w-md mx-4 bg-white rounded-lg shadow-md border border-slate-200 p-8 text-center">
            <CheckCircle className="w-16 h-16 text-green-500 mx-auto mb-4" />
            <h1 className="text-2xl font-bold text-slate-900 mb-2">{status ?? 'Order Successful!'}</h1>
            <p className="text-slate-600 mb-6">
              {!status && 'Thank you for your purchase. You should receive a confirmation email shortly.'}
            </p>

            {sessionData && (
              <div className="bg-slate-50 rounded-lg p-4 mb-6">
                <p className="text-sm text-slate-600">Order ID</p>
                <p className="font-mono text-sm">{sessionData.id}</p>
              </div>
            )}

            <div className="space-y-3">
              <Link to="/" className="block">
                <Button className="w-full">
                  Continue Shopping
                </Button>
              </Link>
            </div>
        </div>
      </div>

      {/* Footer */}
      <div className="mt-auto">
        <Footer />
      </div>
    </div>
  )
}
